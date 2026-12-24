import XCTest
@testable import BasicEventProducer

/// `GET /v1/events/{eventId}` as the app reads it: the request, and what each
/// answer becomes.
@MainActor
final class EventStateClientTests: XCTestCase {
    private var fixture: StoreFixture!
    /// The server's answer: a status and a body. Throwing means no network.
    private var reply: () throws -> (status: Int, body: String) = { (200, "{}") }
    private var requests: [URLRequest] = []

    private let eventId = UUID(uuidString: "ABCDEF01-2345-6789-ABCD-EF0123456789")!
    private let wireId = "abcdef01-2345-6789-abcd-ef0123456789"
    private let moved = Date(timeIntervalSince1970: 1_782_000_000.25)

    override func setUp() async throws {
        fixture = try StoreFixture()
        fixture.settings.produceURLString = "https://api.example.test/v1/produce"
        fixture.settings.authToken = "test-owner-token"
    }

    private var client: EventStateClient {
        EventStateClient(settings: fixture.settings, transport: { [unowned self] request in
            requests.append(request)
            let (status, body) = try reply()
            return (Data(body.utf8), HTTPURLResponse.stub(status, url: request.url!))
        })
    }

    /// The owner's view of the event, as the trips function writes it. A nil
    /// entry is left out.
    private func body(eventId: String? = nil, text: String? = #""Noodles by the river""#,
                      createdAt: String? = #""2026-06-21T00:00:00.250Z""#,
                      place: String? = #"{"lat":35.011636,"lon":135.768029}"#, deleted: Bool = false) -> String {
        let entries = [("eventId", "\"\(eventId ?? wireId)\""), ("tripId", "null"), ("type", #""note""#),
                       ("text", text), ("createdAt", createdAt), ("place", place),
                       ("edited", "true"), ("deleted", "\(deleted)")] as [(String, String?)]
        return "{" + entries.compactMap { key, value in value.map { "\"\(key)\":\($0)" } }.joined(separator: ",") + "}"
    }

    private func answer(text: String? = "Noodles by the river", place: EventChanges.Place?,
                        deleted: Bool = false) -> EventServerState {
        .found(OwnerEvent(eventId: wireId, text: text, createdAt: moved, place: place, deleted: deleted))
    }

    func testItAsksForTheEventOnTheProduceHostWithTheToken() async throws {
        fixture.settings.produceURLString = "https://api.example.test/v1/produce?debug=1#top"
        reply = { (200, self.body()) }
        _ = try await client.state(of: eventId)

        let request = try XCTUnwrap(requests.first)
        XCTAssertEqual(requests.count, 1)
        XCTAssertEqual(request.httpMethod, "GET")
        XCTAssertEqual(request.url?.absoluteString, "https://api.example.test/v1/events/\(wireId)")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer test-owner-token")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Accept"), "application/json")
    }

    func testAnAnswerCarriesTheTextTheTimeAndThePlace() async throws {
        let answers: [(body: String, state: EventServerState)] = [
            (body(), answer(place: .at(latitude: 35.011636, longitude: 135.768029))),
            (body(createdAt: #""2026-06-21T00:00:00.250+00:00""#, place: "null"), answer(place: .nowhere)),
            (body(text: "null", place: #"{"lat":35,"lon":-0.5}"#),
             answer(text: nil, place: .at(latitude: 35, longitude: -0.5))),
            // Edited before the archiver stored it: the server cannot tell the place.
            (body(place: nil), answer(place: nil)),
            (body(text: "null", place: "null", deleted: true), answer(text: nil, place: .nowhere, deleted: true)),
        ]
        for (body, expected) in answers {
            reply = { (200, body) }
            let state = try await client.state(of: eventId)
            XCTAssertEqual(state, expected, body)
        }
    }

    func testAnEventTheServerCannotTellAbout() async throws {
        for (status, body, expected) in [
            (404, #"{"error":"no event \#(wireId)"}"#, EventServerState.unknown),
            (404, #"{"message":"Not Found"}"#, .unknown),
            (409, #"{"error":"not archived yet"}"#, .notArchived),
            (410, #"{"error":"this trip was deleted"}"#, .tripDeleted),
        ] {
            reply = { (status, body) }
            let state = try await client.state(of: eventId)
            XCTAssertEqual(state, expected, body)
        }
    }

    func testAnyOtherStatusThrows() async {
        for status in [401, 403, 405, 500, 503] {
            reply = { (status, #"{"error":"no"}"#) }
            await XCTAssertThrowsErrorAsync(try await client.state(of: eventId)) { error in
                XCTAssertEqual(error as? EventStateError, .http(status))
            }
        }
        reply = { throw URLError(.notConnectedToInternet) }
        await XCTAssertThrowsErrorAsync(try await client.state(of: eventId)) { error in
            XCTAssertEqual((error as? URLError)?.code, .notConnectedToInternet)
        }
    }

    /// A server from before the time and the place were in the answer leaves
    /// the phone without the event's time, so its answer says nothing.
    func testAnAnswerThatLeavesSomethingOutIsUnreadable() async {
        for body in [body(createdAt: nil, place: nil), body(text: nil), body(createdAt: #""yesterday""#),
                     body(place: #"{"lat":35}"#), body(eventId: "another-event"), #"[{"id":"srv-1","type":"note"}]"#] {
            reply = { (200, body) }
            await XCTAssertThrowsErrorAsync(try await client.state(of: eventId)) { error in
                XCTAssertEqual(error as? EventStateError, .badResponse, body)
            }
        }
    }

    func testWithoutAnEndpointOrATokenNothingIsAsked() async {
        for (produce, token) in [("", "test-owner-token"), ("https://api.example.test/v1/produce", "")] {
            fixture.settings.produceURLString = produce
            fixture.settings.authToken = token
            await XCTAssertThrowsErrorAsync(try await client.state(of: eventId)) { error in
                XCTAssertEqual(error as? EventStateError, .notConfigured)
            }
        }
        XCTAssertTrue(requests.isEmpty)
    }
}

/// What the phone's copy of an event becomes when the server says what it has.
@MainActor
final class EventStateServiceTests: XCTestCase {
    private var fixture: StoreFixture!
    private var server: FakeEventServer!
    private var tracking: FakeTripTracking!
    private var producer: EventProducer!
    private var tripState: TripStateService!
    private var service: EventStateService!
    /// The status of the next answers to what the phone sends.
    private var produceStatus = 202

    private var store: EventStore { fixture.store }
    private var trips: TripManager { fixture.trips }

    /// Captured times have more digits than the milliseconds on the wire.
    private let taken = Date(timeIntervalSince1970: 1_782_000_000.123_456)
    private let moved = Date(timeIntervalSince1970: 1_781_999_940.5)
    private let noZones = ZoneFilter(zones: [])
    /// A fix as `LocationService` records it.
    private let fix: [String: JSONValue] = [
        "latitude": 35.003921348, "longitude": 135.778442190, "horizontalAccuracy": 8.5, "altitude": 41.2,
        "timestamp": "2026-06-21T00:10:00.000Z",
    ]
    private let river = EventChanges.Place.at(latitude: 35.011636, longitude: 135.768029)

    override func setUp() async throws { try launch(StoreFixture()) }

    /// The app's services over a store, as a launch makes them.
    private func launch(_ fixture: StoreFixture) throws {
        self.fixture = fixture
        fixture.settings.produceURLString = "https://api.example.test/v1/produce"
        server = FakeEventServer()
        tracking = FakeTripTracking()
        producer = EventProducer(settings: fixture.settings, store: fixture.store,
                                 network: { NetworkStatus(isOnline: true, isExpensive: false) },
                                 transport: { [unowned self] _, _, _ in
                                     (Data("{}".utf8), HTTPURLResponse.stub(produceStatus))
                                 })
        tracking.producer = producer
        tripState = TripStateService(trips: fixture.trips, store: fixture.store, client: FakeTripServer(),
                                     tracking: tracking, producer: producer, defaults: fixture.defaults)
        service = EventStateService(store: fixture.store, client: server, tripState: tripState)
    }

    // MARK: Helpers

    private func sentNote(_ text: String = "Lunch", trip: EventStore.TripStamp = .active) -> Event {
        let note = store.create(type: .note, createdAt: taken, text: text,
                                metadata: fix.merging(NoteMetrics.metadata(for: text)) { $1 }, trip: trip)
        note.status = .sent
        note.lastAttemptAt = Date()
        store.save()
        return note
    }

    /// The server's answer about an event: what the phone sent it with, except as given.
    private func answer(_ event: Event, text: String? = "Lunch", createdAt: Date? = nil,
                        place: EventChanges.Place? = .at(latitude: 35.003921348, longitude: 135.778442190),
                        deleted: Bool = false) -> Result<EventServerState, Error> {
        let onTheWire = Formatters.iso8601.date(from: Formatters.iso(createdAt ?? taken))!
        return .success(.found(OwnerEvent(eventId: event.wireID, text: text, createdAt: onTheWire, place: place,
                                          deleted: deleted)))
    }

    /// Everything an answer can change on an event.
    private struct Copy: Equatable {
        var text: String?
        var createdAt: Date
        var metadata: [String: JSONValue]
        var serverValues: String?
        var deletedOnWebsite: Bool

        @MainActor init(_ event: Event) {
            (text, createdAt, metadata) = (event.text, event.createdAt, event.metadata)
            (serverValues, deletedOnWebsite) = (event.serverValuesJSON, event.deletedOnWebsite)
        }
    }

    private func check(_ event: Event, file: StaticString = #filePath, line: UInt = #line) async {
        let couldCheck = await service.check(event)
        XCTAssertTrue(couldCheck, file: file, line: line)
    }

    // MARK: What the owner changed on the website

    func testAnEditedTextIsShown() async {
        let note = sentNote()
        let before = Copy(note)
        server.answers = [answer(note, text: "Noodles by the river")]
        await check(note)

        XCTAssertEqual(server.asked, [note.id])
        var expected = before
        expected.text = "Noodles by the river"
        expected.metadata["characterCount"] = 20
        XCTAssertEqual(Copy(note), expected)
    }

    func testAClearedCaptionIsGone() async {
        let photo = fixture.attempted(.photo, text: "Harbor")
        server.answers = [answer(photo, text: nil, createdAt: photo.createdAt, place: .nowhere)]
        await check(photo)
        XCTAssertNil(photo.text)
    }

    func testANewTimeIsShown() async {
        let note = sentNote()
        var expected = Copy(note)
        server.answers = [answer(note, createdAt: moved)]
        await check(note)
        expected.createdAt = moved
        XCTAssertEqual(Copy(note), expected)
    }

    func testANewPlaceReplacesTheFix() async {
        let note = sentNote()
        var expected = Copy(note)
        server.answers = [answer(note, place: river)]
        await check(note)
        expected.metadata = PlaceEdit.metadata(expected.metadata, movedTo: river)
        XCTAssertEqual(Copy(note), expected)
        XCTAssertEqual(note.place, river)
        XCTAssertNil(note.metadata["altitude"])
    }

    func testARemovedPlaceIsGone() async {
        let note = sentNote()
        server.answers = [answer(note, place: .nowhere)]
        await check(note)
        XCTAssertEqual(note.place, .nowhere)
        XCTAssertEqual(note.metadata, NoteMetrics.metadata(for: "Lunch").merging(
            note.metadata.filter { $0.key == "device" }) { $1 })
        XCTAssertEqual(note.text, "Lunch")
    }

    /// The answer repeats what the phone sent, with the time to the
    /// millisecond. The event keeps its own.
    func testAnUneditedEventStaysAsItIs() async throws {
        let note = sentNote()
        let before = Copy(note)
        server.answers = [answer(note), answer(note, place: .at(latitude: 35.003921, longitude: 135.778442))]
        await check(note)
        await check(note)
        XCTAssertEqual(server.asked.count, 2)
        XCTAssertEqual(Copy(note), before)
        XCTAssertEqual(note.createdAt.timeIntervalSince1970, taken.timeIntervalSince1970)
    }

    func testAPlaceTheServerCannotTellStaysAsItIs() async {
        let note = sentNote()
        let place = note.place
        server.answers = [answer(note, text: "Noodles", place: nil)]
        await check(note)
        XCTAssertEqual(note.text, "Noodles")
        XCTAssertEqual(note.place, place)
        XCTAssertEqual(note.metadata["altitude"], 41.2)
    }

    func testATripRenamedThroughItsStartIsRenamedHere() async {
        let trip = trips.startTrip(named: "Kyto", publishWhileLive: true)
        let start = fixture.attempted(.tripStart, text: "Kyto")
        server.answers = [answer(start, text: "Kyoto", createdAt: start.createdAt, place: .nowhere)]
        await check(start)
        XCTAssertEqual(start.text, "Kyoto")
        XCTAssertEqual(start.metadata["name"], "Kyoto")
        XCTAssertEqual(trips.name(for: trip.id), "Kyoto")
    }

    /// The text of a fix cannot be edited anywhere, and its time and place
    /// are what was recorded.
    func testAFixTakesNothingButItsDeletion() async {
        let fix = store.create(type: .locationStream, createdAt: taken, metadata: fix)
        fix.status = .sent
        let before = Copy(fix)
        server.answers = [answer(fix, text: "Harbor", createdAt: moved, place: .nowhere)]
        await check(fix)
        XCTAssertEqual(Copy(fix), before)
        server.answers = [answer(fix, deleted: true)]
        await check(fix)
        XCTAssertTrue(fix.deletedOnWebsite)
    }

    // MARK: The phone's own edits

    func testAnEditOnItsWayStaysOnTopOfTheAnswer() async throws {
        for fate in ["accepted", "refused", "discarded"] {
            let note = sentNote()
            let edit = try XCTUnwrap(store.edit(note, text: "Noodles"))
            server.answers = [answer(note, text: "Soba", createdAt: moved, place: .nowhere)]
            await check(note)
            XCTAssertEqual(note.text, "Noodles")
            XCTAssertEqual(note.createdAt, moved)
            XCTAssertEqual(note.place, .nowhere)

            if fate == "discarded" {
                store.delete(edit)
            } else {
                produceStatus = fate == "accepted" ? 202 : 400
                await producer.send(edit)
            }
            XCTAssertEqual(note.text, fate == "accepted" ? "Noodles" : "Soba", fate)
            XCTAssertEqual(note.createdAt, moved, fate)
            XCTAssertEqual(note.place, .nowhere, fate)
        }
    }

    /// The answer repeats what the phone sent. Once the edits are gone, the
    /// event has the last digits of its time and every reading of its fix again.
    func testAnUneditedEventComesBackWholeUnderItsEdits() async throws {
        let note = sentNote()
        let before = Copy(note)
        let edit = try XCTUnwrap(store.revise(note, EventChanges(text: "Noodles", createdAt: moved, place: river),
                                              zones: noZones))
        server.answers = [answer(note, place: .at(latitude: 35.003921, longitude: 135.778442))]
        await check(note)
        XCTAssertEqual([note.text, "\(note.createdAt)"], ["Noodles", "\(moved)"])
        store.delete(edit)
        XCTAssertEqual(Copy(note), before)
    }

    /// The server read the event before it accepted the edit, and its answer
    /// came after.
    func testAnAnswerOlderThanAnAcceptedEditIsDropped() async throws {
        let note = sentNote()
        let edit = try XCTUnwrap(store.edit(note, text: "Noodles"))
        server.answers = [answer(note), answer(note, text: "Noodles", place: river)]
        server.beforeAnswer = { [producer] in await producer?.send(edit) }
        await check(note)
        XCTAssertEqual(edit.status, .sent)
        XCTAssertEqual(server.asked, [note.id, note.id])
        XCTAssertEqual(note.text, "Noodles")
        XCTAssertEqual(note.place, river, "the second answer counts")
        XCTAssertNil(note.serverValuesJSON)
    }

    /// Only an accepted edit of the same event makes an answer old.
    func testOtherChangesDuringTheQuestionKeepTheAnswer() async throws {
        let note = sentNote(), other = sentNote("Dinner")
        let elsewhere = try XCTUnwrap(store.edit(other, text: "Late dinner"))
        let refused = try XCTUnwrap(store.edit(note, text: "Noodles"))
        server.answers = [answer(note, text: "Soba")]
        server.beforeAnswer = { [unowned self] in
            await producer.send(elsewhere)
            produceStatus = 400
            await producer.send(refused)
            _ = store.revise(note, EventChanges(createdAt: moved), zones: noZones)
        }
        await check(note)
        XCTAssertEqual(server.asked, [note.id])
        XCTAssertEqual(note.text, "Soba")
        XCTAssertEqual(note.createdAt, moved, "an edit made meanwhile is on top")
    }

    /// A build from before the phone kept the server's values stored nothing
    /// beside an edit that was waiting or refused.
    func testAnswersSetTheEditsOfAnEarlierBuildRight() async throws {
        for isRefused in [true, false] {
            let note = sentNote()
            let edit = try XCTUnwrap(store.revise(note, EventChanges(text: "Noodles", createdAt: moved, place: .nowhere),
                                                  zones: noZones))
            if isRefused { (edit.status, edit.isRejected) = (.failed, true) }
            note.serverValuesJSON = nil
            server.answers = [answer(note)]
            await check(note)

            XCTAssertEqual(note.text, isRefused ? "Lunch" : "Noodles")
            store.delete(edit)
            XCTAssertEqual(note.text, "Lunch")
            XCTAssertEqual(Formatters.iso(note.createdAt), Formatters.iso(taken))
            XCTAssertEqual(note.place, .at(latitude: 35.003921348, longitude: 135.778442190))
            XCTAssertNil(note.serverValuesJSON)
        }
    }

    // MARK: Deleted on the website

    func testADeletedEventIsMarkedForGood() async throws {
        let note = sentNote()
        let id = note.id
        server.answers = [answer(note, text: nil, place: .nowhere, deleted: true)]
        await check(note)

        XCTAssertTrue(note.deletedOnWebsite)
        XCTAssertEqual(note.text, "Lunch", "the copy on the phone is the only one left to read")
        XCTAssertEqual(note.place, .at(latitude: 35.003921348, longitude: 135.778442190))
        await check(note)
        XCTAssertEqual(server.asked, [id], "a deletion is final")

        try launch(StoreFixture(relaunching: fixture))
        XCTAssertEqual(store.event(withId: id)?.deletedOnWebsite, true)
    }

    func testAnEventDeletedOnTheWebsiteTakesNoEditAndQueuesNothing() async throws {
        let note = sentNote()
        let earlier = try XCTUnwrap(store.edit(note, text: "Noodles"))
        server.answers = [answer(note, text: nil, place: .nowhere, deleted: true)]
        await check(note)
        XCTAssertNil(store.edit(note, text: "Soba"))
        XCTAssertNil(store.revise(note, EventChanges(createdAt: moved, place: .nowhere), zones: noZones))
        XCTAssertEqual(note.text, "Noodles")
        store.delete(earlier)
        XCTAssertEqual(note.text, "Noodles", "the server has no text for it")

        XCTAssertEqual(store.deleteEverywhere([note]).count, 0)
        XCTAssertEqual(fixture.allEvents.count, 0, "the copy is gone, and nothing is queued")
    }

    // MARK: A deleted trip

    func testADeletedTripStopsAsWithItsOwnAnswer() async {
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let note = sentNote()
        let unsent = store.create(type: .note, text: "Dinner")
        tracking.isStreaming = true
        server.answers = [.success(.tripDeleted)]
        await check(note)

        XCTAssertTrue(trips.isDeleted(trip.id))
        XCTAssertNil(trips.activeTrip)
        XCTAssertEqual(tracking.stops, 1)
        XCTAssertEqual(tripState.unannouncedDeletions, ["Kyoto"])
        XCTAssertFalse(note.deletedOnWebsite)
        await producer.flushPending()
        XCTAssertEqual(unsent.status, .pending)

        await check(note)
        XCTAssertEqual(server.asked.count, 1, "nothing is asked about an event of a deleted trip")
    }

    // MARK: Nothing changes

    func testAFailureChangesNothingAndIsReported() async {
        let note = sentNote()
        let before = Copy(note)
        for error in [URLError(.notConnectedToInternet), EventStateError.http(401), EventStateError.http(500),
                      EventStateError.badResponse, EventStateError.notConfigured] as [Error] {
            server.answers = [.failure(error)]
            let couldCheck = await service.check(note)
            XCTAssertFalse(couldCheck, "\(error)")
            XCTAssertEqual(Copy(note), before, "\(error)")
        }
    }

    func testAnEventTheServerCannotTellAboutYetIsNoFailure() async {
        let note = sentNote()
        let before = Copy(note)
        for state in [EventServerState.unknown, .notArchived] {
            server.answers = [.success(state)]
            await check(note)
            XCTAssertEqual(Copy(note), before, "\(state)")
        }
        XCTAssertEqual(server.asked, [note.id, note.id])
    }

    // MARK: What is asked

    func testOnlySentEventsThatCanChangeAreAskedAbout() async throws {
        let sent: [EventType] = [.note, .location, .photo, .video, .audio, .tripStart, .tripSummary, .tripPause,
                                 .tripResume, .locationStream, .llm, .bluetooth, .sensorSnapshot]
        for type in sent {
            let event = fixture.attempted(type)
            server.answers = [.success(.unknown)]
            await check(event)
            XCTAssertEqual(server.asked.last, event.id, "\(type)")
        }
        let asked = server.asked.count

        for type in [EventType.tripEnd, .eventEdit, .eventDelete, .tripDelete] { await check(fixture.attempted(type)) }
        for status in [EventStatus.pending, .sending, .failed] {
            await check(fixture.attempted(.note, status: status))
        }
        let deleting = trips.startTrip(named: "Osaka", publishWhileLive: true)
        let queued = sentNote()
        trips.endTrip()
        _ = store.deleteTrip(deleting.id)
        await check(queued)
        let gone = trips.startTrip(named: "Nara", publishWhileLive: true)
        let kept = sentNote()
        trips.markDeleted(gone.id)
        await check(kept)
        XCTAssertEqual(server.asked.count, asked)
    }

    func testTwoScreensOfOneEventAskOnce() async {
        let note = sentNote(), other = sentNote("Dinner")
        server.answers = [answer(note, text: "Noodles"), answer(other, text: "Late dinner")]
        async let first = service.check(note)
        async let second = service.check(note)
        let both = await [first, second]
        XCTAssertEqual(both, [true, true])
        XCTAssertEqual(server.asked, [note.id])
        await check(other)
        XCTAssertEqual([note.text, other.text], ["Noodles", "Late dinner"])
    }

    func testAnEventRemovedDuringTheQuestionIsLeftAlone() async throws {
        let note = sentNote()
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let inTrip = sentNote()
        let before = Copy(inTrip)
        server.answers = [answer(note, text: "Noodles"), answer(inTrip, text: "Noodles")]
        server.beforeAnswer = { [store] in store.delete(note) }
        await check(note)
        XCTAssertFalse(note.isStored)
        server.beforeAnswer = { [trips] in trips.markDeleted(trip.id) }
        await check(inTrip)
        XCTAssertEqual(Copy(inTrip), before, "an event of a deleted trip keeps what the phone has")
    }

    // MARK: Whether an event was deleted

    func testItTellsWhetherASentEventWasDeletedAndTheEventTakesTheAnswer() async {
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let note = sentNote()
        server.answers = [answer(note, text: "Noodles"), answer(note, text: nil, place: .nowhere, deleted: true)]
        var wasDeleted = await service.wasDeleted(note.id, ofTrip: trip.id)
        XCTAssertEqual(wasDeleted, false)
        XCTAssertEqual(note.text, "Noodles")

        wasDeleted = await service.wasDeleted(note.id, ofTrip: trip.id)
        XCTAssertEqual(wasDeleted, true)
        XCTAssertTrue(note.deletedOnWebsite)
        XCTAssertEqual(server.asked, [note.id, note.id])
    }

    func testAnEventNeverSentCannotHaveBeenDeleted() async {
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let wasDeleted = await service.wasDeleted(store.create(type: .note, text: "Lunch").id, ofTrip: trip.id)
        XCTAssertEqual(wasDeleted, false)
        XCTAssertTrue(server.asked.isEmpty)
    }

    /// One whose upload has no answer, and one that has left the phone.
    func testAnEventTheServerMayHaveIsAskedAboutByItsId() async {
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let unconfirmed = fixture.attempted(.note, text: "Lunch", status: .failed)
        let sent = sentNote("Dinner")
        let removed = (id: sent.id, deleted: answer(sent, deleted: true), kept: answer(sent))
        store.delete(sent)
        for (id, reply, expected) in [
            (unconfirmed.id, answer(unconfirmed), false), (unconfirmed.id, answer(unconfirmed, deleted: true), true),
            (unconfirmed.id, .success(.unknown), false), (unconfirmed.id, .success(.notArchived), false),
            (removed.id, removed.kept, false), (removed.id, removed.deleted, true),
            (removed.id, .success(.notArchived), false),
            // On neither side: it left the phone before the server had it.
            (removed.id, .success(.unknown), true),
        ] as [(UUID, Result<EventServerState, Error>, Bool)] {
            server.answers = [reply]
            let wasDeleted = await service.wasDeleted(id, ofTrip: trip.id)
            XCTAssertEqual(wasDeleted, expected, "\(reply)")
            XCTAssertEqual(server.asked.last, id)
        }
        XCTAssertEqual(server.asked.count, 8)
        XCTAssertEqual(unconfirmed.text, "Lunch")
    }

    func testAnEventIsDeletedWithItsTrip() async {
        for isOnThePhone in [true, false] {
            let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true)
            let note = sentNote()
            let id = note.id
            if !isOnThePhone { store.delete(note) }
            server.answers = [.success(.tripDeleted)]
            let wasDeleted = await service.wasDeleted(id, ofTrip: trip.id)
            XCTAssertEqual(wasDeleted, true)
            XCTAssertEqual(trips.deletedMark(of: trip.id), .confirmed)
        }
    }

    func testWithoutAnAnswerNothingIsKnown() async {
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let note = sentNote(), removed = sentNote()
        let ids = [note.id, removed.id]
        store.delete(removed)
        let failures: [Error] = [URLError(.notConnectedToInternet), EventStateError.http(500), EventStateError.notConfigured]
        for id in ids {
            for error in failures {
                server.answers = [.failure(error)]
                let wasDeleted = await service.wasDeleted(id, ofTrip: trip.id)
                XCTAssertNil(wasDeleted, "\(error)")
            }
        }
        server.answers = [answer(note, deleted: true)]
        server.beforeAnswer = { [store] in store.delete(note) }
        let wasDeleted = await service.wasDeleted(ids[0], ofTrip: trip.id)
        XCTAssertNil(wasDeleted, "it left the phone during the question, and the answer was not read")
    }
}

/// Answers `EventStateFetching` in turn, and records what it was asked.
@MainActor
final class FakeEventServer: EventStateFetching {
    /// The next answers.
    var answers: [Result<EventServerState, Error>] = []
    /// Answers once those have run out. Without it the request gets a network error.
    var otherwise: ((UUID) throws -> EventServerState)?
    private(set) var asked: [UUID] = []
    /// Runs before the next answer, then clears.
    var beforeAnswer: (() async -> Void)?
    /// How long each answer takes.
    var delay: Duration = .zero
    /// The most questions that waited for an answer at the same time.
    private(set) var mostAtOnce = 0
    private var waiting = 0

    func state(of eventId: UUID) async throws -> EventServerState {
        asked.append(eventId)
        waiting += 1
        mostAtOnce = max(mostAtOnce, waiting)
        defer { waiting -= 1 }
        if delay > .zero { try await Task.sleep(for: delay) }
        let hook = beforeAnswer
        beforeAnswer = nil
        let answer = answers.isEmpty ? nil : answers.removeFirst()
        await hook?()
        if let answer { return try answer.get() }
        guard let otherwise else { throw URLError(.notConnectedToInternet) }
        return try otherwise(eventId)
    }
}
