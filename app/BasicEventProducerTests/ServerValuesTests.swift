import XCTest
@testable import BasicEventProducer

/// An event on the phone shows what the server has, with the phone's own edits
/// that are still on their way on top. A refused or discarded edit goes back.
@MainActor
final class ServerValuesTests: XCTestCase {
    private var fixture: StoreFixture!
    private var producer: EventProducer!
    /// Status returned for a request, by its envelopes. Throwing means a network error.
    private var reply: ([[String: Any]]) throws -> Int = { _ in 202 }
    /// Runs while the next request is on its way, then clears.
    private var onItsWay: (() async throws -> Void)?
    /// Envelopes of every request, in order.
    private var requests: [[[String: Any]]] = []

    private var store: EventStore { fixture.store }

    /// Captured times have more digits than the milliseconds on the wire.
    private let taken = Date(timeIntervalSince1970: 1_782_000_000.123_456)
    private let earlier = Date(timeIntervalSince1970: 1_781_999_940.5)
    private let noZones = ZoneFilter(zones: [])
    /// A fix as `LocationService` records it.
    private let fix: [String: JSONValue] = [
        "latitude": 35.003921348, "longitude": 135.778442190, "horizontalAccuracy": 8.5, "altitude": 41.2,
        "verticalAccuracy": 3.5, "timestamp": "2026-06-21T00:10:00.000Z", "speed": 1.25, "course": 90.5,
    ]

    override func setUp() async throws {
        fixture = try StoreFixture()
        fixture.settings.produceURLString = "https://example.test/v1/produce"
        producer = EventProducer(settings: fixture.settings, store: store,
                                 network: { NetworkStatus(isOnline: true, isExpensive: false) },
                                 transport: { [unowned self] _, body, _ in try await respond(to: body) })
    }

    override func tearDown() async throws {
        producer = nil
        fixture = nil
    }

    private func respond(to body: Data) async throws -> (Data, URLResponse) {
        let envelopes = try Self.envelopes(in: body)
        requests.append(envelopes)
        let hook = onItsWay
        onItsWay = nil
        try await hook?()
        return (Data(#"{"error":"no"}"#.utf8), HTTPURLResponse.stub(try reply(envelopes)))
    }

    /// The `event` or `events` part of a multipart body.
    private static func envelopes(in body: Data) throws -> [[String: Any]] {
        let parts = String(decoding: body, as: UTF8.self).components(separatedBy: "\r\n\r\n")
        let json = try XCTUnwrap(parts.dropFirst().first?.components(separatedBy: "\r\n").first)
        let object = try JSONSerialization.jsonObject(with: Data(json.utf8))
        if let batch = object as? [[String: Any]] { return batch }
        return [try XCTUnwrap(object as? [String: Any])]
    }

    // MARK: What the event shows

    /// What an edit can change on a note, and what depends on it.
    private struct Shown: Equatable {
        var text: String?
        var characters: JSONValue?
        var createdAt: Date
        /// The entries of the fix, with the readings an edit of the place drops.
        var fix: [String: JSONValue]
    }

    private func shown(_ event: Event) -> Shown {
        Shown(text: event.text, characters: event.metadata["characterCount"], createdAt: event.createdAt,
              fix: event.metadata.filter { PlaceEdit.fixKeys.contains($0.key) })
    }

    /// The values after these edits, the oldest first.
    private func values(of captured: Shown, after edits: [EventChanges]) -> Shown {
        edits.reduce(into: captured) { shown, edit in
            if let text = edit.text { (shown.text, shown.characters) = (text, .int(text.count)) }
            if let createdAt = edit.createdAt { shown.createdAt = createdAt }
            if case .at(let latitude, let longitude)? = edit.place {
                shown.fix = ["latitude": .double(latitude), "longitude": .double(longitude)]
            } else if edit.place == .nowhere {
                shown.fix = [:]
            }
        }
    }

    private func sentNote(_ text: String = "Lunch") -> Event {
        let note = store.create(type: .note, createdAt: taken, text: text,
                                metadata: fix.merging(NoteMetrics.metadata(for: text)) { $1 })
        note.status = .sent
        note.lastAttemptAt = Date()
        store.save()
        return note
    }

    private func revise(_ event: Event, _ changes: EventChanges,
                        file: StaticString = #filePath, line: UInt = #line) throws -> Event {
        try XCTUnwrap(store.revise(event, changes, zones: noZones), "no edit was queued", file: file, line: line)
    }

    // MARK: One edit and two, accepted, refused and discarded in both orders

    private enum Fate: CaseIterable { case accepted, refused, discarded }

    private func settle(_ edit: Event, as fate: Fate) async {
        switch fate {
        case .accepted, .refused:
            reply = { _ in fate == .accepted ? 202 : 400 }
            await producer.send(edit)
        case .discarded:
            store.delete(edit)
        }
    }

    private let edits: [(name: String, first: EventChanges, second: EventChanges)] = [
        ("text", EventChanges(text: "Noodles"), EventChanges(text: "Noodles by the river")),
        ("time", EventChanges(createdAt: Date(timeIntervalSince1970: 1_781_990_000.25)),
         EventChanges(createdAt: Date(timeIntervalSince1970: 1_781_980_000.5))),
        ("place", EventChanges(place: .at(latitude: 35.011636, longitude: 135.768029)), EventChanges(place: .nowhere)),
        ("everything", EventChanges(text: "Tea", createdAt: Date(timeIntervalSince1970: 1_781_970_000), place: .nowhere),
         EventChanges(text: "Green tea", createdAt: Date(timeIntervalSince1970: 1_781_960_000),
                      place: .at(latitude: 35.0394, longitude: 135.7292))),
    ]

    func testOneEditIsKeptOnceAcceptedAndGoesBackOtherwise() async throws {
        for edit in edits.flatMap({ [$0.first, $0.second] }) {
            for fate in Fate.allCases {
                let note = sentNote()
                let captured = shown(note)
                XCTAssertNil(note.serverValuesJSON)
                let queued = try revise(note, edit)
                XCTAssertEqual(shown(note), values(of: captured, after: [edit]), "waiting \(edit)")
                XCTAssertEqual(note.serverValues, ServerValues(text: .init(value: captured.text),
                                                               createdAt: .init(value: captured.createdAt),
                                                               fix: .init(value: captured.fix)))

                await settle(queued, as: fate)

                XCTAssertEqual(shown(note), values(of: captured, after: fate == .accepted ? [edit] : []),
                               "\(fate) \(edit)")
                XCTAssertEqual(note.serverValuesJSON == nil, fate != .refused,
                               "kept while the refused edit can still be sent again")
            }
        }
    }

    /// Every pair of edits, of the same fields and of different ones. The event
    /// shows the edits that were neither refused nor discarded, in the order
    /// they were made, whichever is settled first.
    func testTwoEditsSettledInEitherOrder() async throws {
        for (older, newer) in edits.flatMap({ older in edits.map { (older, $0) } }) {
            for (olderFate, newerFate) in Fate.allCases.flatMap({ first in Fate.allCases.map { (first, $0) } }) {
                for olderFirst in [true, false] {
                    let note = sentNote()
                    let captured = shown(note)
                    let queued = [try revise(note, older.first), try revise(note, newer.second)]
                    let changes = [older.first, newer.second]
                    var fates: [Fate?] = [nil, nil]
                    for index in olderFirst ? [0, 1] : [1, 0] {
                        fates[index] = [olderFate, newerFate][index]
                        await settle(queued[index], as: [olderFate, newerFate][index])
                        let kept = zip(changes, fates).filter { $0.1 == nil || $0.1 == .accepted }.map(\.0)
                        XCTAssertEqual(shown(note), values(of: captured, after: kept),
                                       "\(older.name) \(olderFate), then \(newer.name) \(newerFate), after \(index)")
                    }
                    XCTAssertEqual(note.serverValuesJSON == nil, !fates.contains(.refused))
                    store.delete(queued.filter(\.isStored))
                }
            }
        }
    }

    // MARK: A trip's name

    func testARenamedTripFollowsItsTripStart() async throws {
        for fates in Fate.allCases.flatMap({ first in Fate.allCases.map { [first, $0] } }) {
            for order in [[0, 1], [1, 0]] {
                let trip = fixture.trips.startTrip(named: "Kyto")
                let start = fixture.attempted(.tripStart, text: "Kyto")
                let names = ["Kyoto", "Kyoto in July"]
                let queued = [try revise(start, EventChanges(text: names[0])), try revise(start, EventChanges(text: names[1]))]
                fixture.trips.endTrip()
                XCTAssertEqual(fixture.trips.name(for: trip.id), names[1])

                var settled: [Int: Fate] = [:]
                for index in order {
                    settled[index] = fates[index]
                    await settle(queued[index], as: fates[index])
                    let expected = [1, 0].first { settled[$0] == nil || settled[$0] == .accepted }.map { names[$0] } ?? "Kyto"
                    let step = "\(fates) in the order \(order), after \(index)"
                    XCTAssertEqual(start.text, expected, step)
                    XCTAssertEqual(start.metadata["name"], .string(expected), step)
                    XCTAssertEqual(fixture.trips.name(for: trip.id), expected, step)
                }
                XCTAssertEqual(TripManager(defaults: fixture.defaults).name(for: trip.id), start.text,
                               "the name outlives a relaunch")
            }
        }
    }

    // MARK: How an edit goes out

    /// The server refuses a batch whole. Only the answer to an edit sent alone
    /// decides about that edit.
    func testARefusedBatchLeavesEveryEditToItsOwnAnswer() async throws {
        let note = sentNote()
        let other = sentNote("Dinner")
        let captured = shown(note)
        let moved = EventChanges(createdAt: earlier)
        let bad = try revise(note, moved)
        let good = try revise(note, EventChanges(text: "Noodles"))
        let unrelated = try revise(other, EventChanges(text: "Late dinner"))
        var duringEachRequest: [Shown] = []
        reply = { [unowned self] envelopes in
            duringEachRequest.append(shown(note))
            return envelopes.contains { ($0["meta"] as? [String: Any])?["newCreatedAt"] != nil } ? 400 : 202
        }

        await producer.resendDue()

        XCTAssertEqual(requests.map(\.count), [3, 1, 1, 1])
        let both = values(of: captured, after: [moved, EventChanges(text: "Noodles")])
        let textOnly = values(of: captured, after: [EventChanges(text: "Noodles")])
        XCTAssertEqual(duringEachRequest, [both, both, textOnly, textOnly])
        XCTAssertEqual(shown(note), textOnly)
        XCTAssertEqual(other.text, "Late dinner")
        XCTAssertTrue(bad.isRejected)
        XCTAssertEqual([bad, good, unrelated].map(\.status), [.failed, .sent, .sent])
    }

    func testARefusedEditComesBackOnceItIsSentAgainAndAccepted() async throws {
        let note = sentNote()
        let captured = shown(note)
        let change = EventChanges(text: "Noodles", createdAt: earlier, place: .nowhere)
        let edit = try revise(note, change)
        await settle(edit, as: .refused)
        XCTAssertEqual(shown(note), captured)
        XCTAssertEqual(edit.lastError, "no", "the server's reason stays with the edit")

        var whileSending: Shown?
        reply = { [unowned self] _ in
            whileSending = shown(note)
            return 202
        }
        await producer.send(edit)

        XCTAssertEqual(whileSending, captured)
        XCTAssertEqual(shown(note), values(of: captured, after: [change]))
        XCTAssertNil(note.serverValuesJSON)
    }

    /// "Send all" puts a refused edit into a batch with the others again.
    func testARefusedEditStaysOffWhileItsBatchIsRefusedAgain() async throws {
        let note = sentNote()
        let refused = try revise(note, EventChanges(text: "Noodles"))
        await settle(refused, as: .refused)
        let waiting = try revise(note, EventChanges(place: .nowhere))
        requests = []
        var texts: [String?] = []
        reply = { envelopes in
            texts.append(note.text)
            return envelopes.contains { $0["text"] is String } ? 400 : 202
        }

        await producer.flushPending()

        XCTAssertEqual(requests.map(\.count), [2, 1, 1])
        XCTAssertEqual(texts, ["Lunch", "Lunch", "Lunch"])
        XCTAssertEqual(note.text, "Lunch")
        XCTAssertEqual(note.place, .nowhere)
        XCTAssertEqual([refused, waiting].map(\.status), [.failed, .sent])
    }

    func testAnEditThatDidNotGetThroughStaysOnTop() async throws {
        let note = sentNote()
        let captured = shown(note)
        let change = EventChanges(text: "Noodles")
        let edit = try revise(note, change)
        for failure in [{ throw URLError(.notConnectedToInternet) }, { 503 }, { 401 }] as [() throws -> Int] {
            reply = { _ in try failure() }
            await producer.send(edit)
            XCTAssertEqual(edit.status, .failed)
            XCTAssertEqual(shown(note), values(of: captured, after: [change]))
        }
    }

    func testAnEditDiscardedOnItsWayAndThenAcceptedShows() async throws {
        let note = sentNote()
        let captured = shown(note)
        let change = EventChanges(text: "Noodles", createdAt: earlier)
        let edit = try revise(note, change)
        let later = try revise(note, EventChanges(place: .nowhere))
        var afterDiscard: Shown?
        reply = { [unowned self] _ in
            store.delete(edit)
            afterDiscard = shown(note)
            return 202
        }

        await producer.send(edit)

        XCTAssertEqual(afterDiscard, values(of: captured, after: [EventChanges(place: .nowhere)]))
        XCTAssertEqual(shown(note), values(of: captured, after: [change, EventChanges(place: .nowhere)]),
                       "the server has the edit after all")
        await settle(later, as: .discarded)
        XCTAssertEqual(shown(note), values(of: captured, after: [change]))
    }

    func testTheOnlyEditDiscardedOnItsWayAndThenAcceptedShows() async throws {
        let note = sentNote()
        let captured = shown(note)
        let change = EventChanges(text: "Noodles", place: .nowhere)
        let edit = try revise(note, change)
        var afterDiscard: Shown?
        reply = { [unowned self] _ in
            store.delete(edit)
            afterDiscard = shown(note)
            return 202
        }

        await producer.send(edit)

        XCTAssertEqual(afterDiscard, captured)
        XCTAssertEqual(shown(note), values(of: captured, after: [change]), "the server has the edit after all")
        XCTAssertNil(note.serverValuesJSON)
    }

    /// The server keeps the newer edit, whichever of the two it accepts first.
    func testAnOlderEditDiscardedOnItsWayLeavesTheNewerOne() async throws {
        for status in [202, 400, 503] {
            for isNewerFirst in [true, false] {
                let note = sentNote()
                let captured = shown(note)
                let newer = EventChanges(text: "Tea", place: .nowhere)
                let older = try revise(note, EventChanges(text: "Noodles", createdAt: earlier))
                if isNewerFirst { await settle(try revise(note, newer), as: .accepted) }
                onItsWay = { [unowned self] in
                    store.delete(older)
                    if !isNewerFirst { await settle(try revise(note, newer), as: .accepted) }
                    reply = { _ in status }
                }

                await producer.send(older)

                let kept = status == 202 ? [EventChanges(createdAt: earlier), newer] : [newer]
                XCTAssertEqual(shown(note), values(of: captured, after: kept), "\(status), newer first: \(isNewerFirst)")
                XCTAssertNil(note.serverValuesJSON)
            }
        }
    }

    /// An event whose answer was lost goes out again. It carries what it was
    /// captured with, so a refusal of the edit leaves both sides with the same
    /// event.
    func testAnUnconfirmedEventGoesOutWithoutItsWaitingEdits() async throws {
        let note = sentNote()
        note.status = .failed
        let edit = try revise(note, EventChanges(text: "Noodles", createdAt: earlier, place: .nowhere))

        await producer.send(note)

        let envelope = try XCTUnwrap(requests.last?.first)
        XCTAssertEqual(envelope["text"] as? String, "Lunch")
        XCTAssertEqual(envelope["createdAt"] as? String, Formatters.iso(taken))
        let meta = try XCTUnwrap(envelope["meta"] as? [String: Any])
        XCTAssertEqual(meta["characterCount"] as? Int, 5)
        XCTAssertEqual(meta["latitude"] as? Double, 35.003921348)
        XCTAssertEqual(meta["altitude"] as? Double, 41.2)
        XCTAssertEqual(note.text, "Noodles", "the phone shows the edit")

        await settle(edit, as: .refused)
        XCTAssertEqual(note.text, "Lunch")
    }

    // MARK: Text that was not there

    func testACaptionThatIsRefusedOrClearedLeavesNoText() async throws {
        let photo = fixture.attempted(.photo)
        await settle(try revise(photo, EventChanges(text: "Harbor")), as: .refused)
        XCTAssertNil(photo.text)
        await settle(try revise(photo, EventChanges(text: "Harbor")), as: .accepted)
        XCTAssertEqual(photo.text, "Harbor")
        let cleared = try revise(photo, EventChanges(text: ""))
        XCTAssertNil(photo.text)
        await settle(cleared, as: .discarded)
        XCTAssertEqual(photo.text, "Harbor")
        await settle(try revise(photo, EventChanges(text: "")), as: .accepted)
        XCTAssertNil(photo.text)
    }

    // MARK: Relaunch, and events the server no longer has

    func testARelaunchKeepsWhatTheServerHas() async throws {
        let note = sentNote()
        let captured = shown(note)
        let id = note.id
        let edit = try revise(note, EventChanges(text: "Noodles", createdAt: earlier, place: .nowhere))
        let editID = edit.id

        fixture = try StoreFixture(relaunching: fixture)
        let after = try XCTUnwrap(store.event(withId: id))
        XCTAssertEqual(after.text, "Noodles")
        store.delete(try XCTUnwrap(store.event(withId: editID)))
        XCTAssertEqual(shown(after), captured)
    }

    /// The phone holds the only copy of an event of a deleted trip.
    func testAnEventOfADeletedTripKeepsItsChanges() throws {
        let trip = fixture.trips.startTrip(named: "Kyoto")
        let note = sentNote()
        let edit = try revise(note, EventChanges(text: "Noodles"))
        fixture.trips.markDeleted(trip.id)

        XCTAssertNil(store.revise(note, EventChanges(text: "Noodles by the river"), zones: noZones))
        store.delete(edit)
        XCTAssertEqual(note.text, "Noodles by the river")
        XCTAssertNil(note.serverValuesJSON)
    }

    func testAnEditOutlivesItsEvent() async throws {
        let note = sentNote()
        let edits = [try revise(note, EventChanges(text: "Noodles")), try revise(note, EventChanges(text: "Tea"))]
        store.delete(note)
        await settle(edits[0], as: .refused)
        await settle(edits[1], as: .accepted)
        XCTAssertEqual(edits.map(\.status), [.failed, .sent])
    }
}
