import XCTest
@testable import BasicEventProducer

/// `GET /v1/trips/{tripId}` as the app reads it: the request, and what each
/// answer becomes.
@MainActor
final class TripStateClientTests: XCTestCase {
    private var fixture: StoreFixture!
    /// The server's answer: a status and a body. Throwing means no network.
    private var reply: () throws -> (status: Int, body: String) = { (200, "{}") }
    private var requests: [URLRequest] = []

    private let tripId = UUID(uuidString: "ABCDEF01-2345-6789-ABCD-EF0123456789")!
    private let wireId = "abcdef01-2345-6789-abcd-ef0123456789"

    override func setUp() async throws {
        fixture = try StoreFixture()
        fixture.settings.produceURLString = "https://api.example.test/v1/produce"
        fixture.settings.authToken = "test-owner-token"
    }

    private var client: TripStateClient {
        TripStateClient(settings: fixture.settings, transport: { [unowned self] request in
            requests.append(request)
            let (status, body) = try reply()
            return (Data(body.utf8), HTTPURLResponse.stub(status, url: request.url!))
        })
    }

    /// The owner's view of the trip, as the trips function writes it.
    private func ownerTrip(withheld: String?, holdReleasedAt: String?, tripId: String? = nil) -> String {
        let quoted = { (value: String?) in value.map { "\"\($0)\"" } ?? "null" }
        return """
        {"tripId":"\(tripId ?? wireId)","name":"Kyoto","startedAt":"2026-12-20T09:00:00.000Z","endedAt":null,\
        "status":"live","withheld":\(quoted(withheld)),"holdReleasedAt":\(quoted(holdReleasedAt))}
        """
    }

    func testItAsksForTheTripOnTheProduceHostWithTheToken() async throws {
        fixture.settings.produceURLString = "https://api.example.test/v1/produce?debug=1#top"
        reply = { (200, self.ownerTrip(withheld: "held", holdReleasedAt: nil)) }
        _ = try await client.state(of: tripId)

        let request = try XCTUnwrap(requests.first)
        XCTAssertEqual(request.httpMethod, "GET")
        XCTAssertEqual(request.url?.absoluteString, "https://api.example.test/v1/trips/\(wireId)")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer test-owner-token")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Accept"), "application/json")
    }

    func testAReleasedTripCarriesTheTimeOfItsRelease() async throws {
        reply = { (200, self.ownerTrip(withheld: nil, holdReleasedAt: "2026-12-21T10:15:30.250Z")) }
        let state = try await client.state(of: tripId)
        let released = Formatters.iso8601.date(from: "2026-12-21T10:15:30.250Z")
        XCTAssertEqual(state, .found(OwnerTrip(tripId: wireId, withheld: nil, holdReleasedAt: released)))
    }

    func testATimeWithoutFractionalSecondsIsRead() async throws {
        reply = { (200, self.ownerTrip(withheld: nil, holdReleasedAt: "2026-12-21T10:15:30Z")) }
        let state = try await client.state(of: tripId)
        XCTAssertEqual(state, .found(OwnerTrip(tripId: wireId, withheld: nil,
                                               holdReleasedAt: Date(timeIntervalSince1970: 1_797_848_130))))
    }

    func testAStillHeldTripHasNoRelease() async throws {
        reply = { (200, self.ownerTrip(withheld: "held", holdReleasedAt: nil)) }
        let state = try await client.state(of: tripId)
        XCTAssertEqual(state, .found(OwnerTrip(tripId: wireId, withheld: "held", holdReleasedAt: nil)))
    }

    func testAHiddenTripKeepsItsWithheldReason() async throws {
        reply = { (200, self.ownerTrip(withheld: "hidden", holdReleasedAt: nil)) }
        let state = try await client.state(of: tripId)
        XCTAssertEqual(state, .found(OwnerTrip(tripId: wireId, withheld: "hidden", holdReleasedAt: nil)))
    }

    func testUnknownAndDeletedTrips() async throws {
        reply = { (404, #"{"error":"no trip \#(self.wireId)"}"#) }
        let unknown = try await client.state(of: tripId)
        XCTAssertEqual(unknown, .unknown)
        reply = { (410, #"{"error":"this trip was deleted"}"#) }
        let deleted = try await client.state(of: tripId)
        XCTAssertEqual(deleted, .deleted)
    }

    func testARefusedTokenThrowsWithTheServersMessage() async {
        reply = { (401, #"{"error":"missing or invalid bearer token"}"#) }
        await XCTAssertThrowsErrorAsync(try await client.state(of: tripId)) { error in
            XCTAssertEqual(error as? TripStateError, .http(401, "missing or invalid bearer token"))
        }
    }

    func testNoNetworkThrows() async {
        reply = { throw URLError(.notConnectedToInternet) }
        await XCTAssertThrowsErrorAsync(try await client.state(of: tripId)) { error in
            XCTAssertEqual((error as? URLError)?.code, .notConnectedToInternet)
        }
    }

    func testAnAnswerAboutAnotherTripOrNoTripIsUnreadable() async {
        for body in [ownerTrip(withheld: nil, holdReleasedAt: nil, tripId: "another-trip"),
                     #"[{"id":"srv-1","type":"note"}]"#,
                     ownerTrip(withheld: nil, holdReleasedAt: "yesterday")] {
            reply = { (200, body) }
            await XCTAssertThrowsErrorAsync(try await client.state(of: tripId)) { error in
                XCTAssertEqual(error as? TripStateError, .badResponse, body)
            }
        }
    }

    func testWithoutAnEndpointOrATokenNothingIsAsked() async {
        for (produce, token) in [("", "test-owner-token"), ("https://api.example.test/v1/produce", "")] {
            fixture.settings.produceURLString = produce
            fixture.settings.authToken = token
            await XCTAssertThrowsErrorAsync(try await client.state(of: tripId)) { error in
                XCTAssertEqual(error as? TripStateError, .notConfigured)
            }
        }
        XCTAssertTrue(requests.isEmpty)
    }
}

/// What the app does with the server's answer about a trip: a released hold
/// opens the trip's page in the Blog tab, a deleted trip stops recording on the
/// phone, and anything else leaves the trip as it was.
@MainActor
final class TripStateServiceTests: XCTestCase {
    private var fixture: StoreFixture!
    private var server: FakeTripServer!
    private var tracking: FakeTripTracking!
    private var producer: EventProducer!
    /// Event types of every request the producer sent.
    private var sentTypes: [String] = []
    private let now = Date(timeIntervalSince1970: 5_000)
    private let blog = URL(string: "https://blog.example.com")!
    private let releasedAt = Date(timeIntervalSince1970: 1_797_848_130)

    private var trips: TripManager { fixture.trips }
    private var store: EventStore { fixture.store }

    override func setUp() async throws {
        fixture = try StoreFixture()
        fixture.settings.produceURLString = "https://api.example.test/v1/produce"
        fixture.settings.attachDeviceContext = false
        server = FakeTripServer()
        tracking = FakeTripTracking()
        producer = EventProducer(settings: fixture.settings, store: fixture.store,
                                 network: { NetworkStatus(isOnline: true, isExpensive: false) },
                                 transport: { [unowned self] _, body, _ in
                                     sentTypes += Self.types(in: body)
                                     return (Data("{}".utf8), HTTPURLResponse.stub(202))
                                 })
        tracking.producer = producer
    }

    private func makeService() -> TripStateService {
        TripStateService(trips: trips, client: server, tracking: tracking, producer: producer,
                         defaults: fixture.defaults, now: { [unowned self] in now })
    }

    /// The `type` of each envelope in a produce body.
    private static func types(in body: Data) -> [String] {
        let text = String(decoding: body, as: UTF8.self)
        return text.matches(of: #/"type":"([a-z_]+)"/#).map { String($0.output.1) }
    }

    private func heldTrip() -> TripRecord {
        trips.startTrip(named: "Kyoto", publishWhileLive: false, at: Date(timeIntervalSince1970: 1_000))
    }

    private func found(withheld: String?, holdReleasedAt: Date?, of trip: TripRecord) -> TripServerState {
        .found(OwnerTrip(tripId: trip.id.uuidString.lowercased(), withheld: withheld, holdReleasedAt: holdReleasedAt))
    }

    private func blogTarget() -> String? {
        BlogURL.target(base: blog, activeTrip: trips.activeTrip, token: "secret")?.absoluteString
    }

    /// The trip as the Blog tab shows it: HELD on the home page.
    private func assertHeld(_ trip: TripRecord, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertEqual(trips.activeTrip?.isHeld, true, file: file, line: line)
        XCTAssertNil(trips.activeTrip?.holdReleasedAt, file: file, line: line)
        XCTAssertEqual(blogTarget(), "https://blog.example.com/?token=secret", file: file, line: line)
        XCTAssertEqual(trips.activeTrip.map { LiveBadge(trip: $0).text }, "HELD", file: file, line: line)
    }

    // MARK: Released

    func testAReleasedTripOpensItsOwnPageWithTheLiveBadge() async {
        let trip = heldTrip()
        server.answers[trip.id] = .success(found(withheld: nil, holdReleasedAt: releasedAt, of: trip))

        await makeService().checkActiveTrip()

        XCTAssertEqual(server.asked, [trip.id])
        XCTAssertEqual(trips.activeTrip?.holdReleasedAt, releasedAt)
        XCTAssertEqual(trips.activeTrip?.isHeld, false)
        XCTAssertEqual(blogTarget(),
                       "https://blog.example.com/?trip=trips/\(trip.id.uuidString.lowercased())&token=secret")
        XCTAssertEqual(trips.activeTrip.map { LiveBadge(trip: $0).text }, "● LIVE")
        XCTAssertEqual(TripManager(defaults: fixture.defaults).activeTrip?.holdReleasedAt, releasedAt,
                       "the release outlives a relaunch")
    }

    func testAReleasedTripThatTheOwnerAlsoHidOpensItsOwnPage() async {
        let trip = heldTrip()
        server.answers[trip.id] = .success(found(withheld: "hidden", holdReleasedAt: releasedAt, of: trip))
        await makeService().checkActiveTrip()
        XCTAssertEqual(trips.activeTrip?.isHeld, false, "the page that offers Re-publish opens")
    }

    func testAPausedReleasedTripShowsThePause() async {
        let trip = heldTrip()
        trips.pauseTrip(trackingWasOn: false, at: Date(timeIntervalSince1970: 2_000))
        server.answers[trip.id] = .success(found(withheld: nil, holdReleasedAt: releasedAt, of: trip))
        await makeService().checkActiveTrip()
        XCTAssertEqual(trips.activeTrip.map { LiveBadge(trip: $0).text }, "PAUSED")
    }

    func testTheFirstReleaseIsKept() async {
        let trip = heldTrip()
        server.answers[trip.id] = .success(found(withheld: nil, holdReleasedAt: releasedAt, of: trip))
        let service = makeService()
        await service.checkActiveTrip()
        server.answers[trip.id] = .success(found(withheld: nil, holdReleasedAt: releasedAt + 60, of: trip))
        await service.checkActiveTrip()
        XCTAssertEqual(trips.activeTrip?.holdReleasedAt, releasedAt)
    }

    func testAReleaseOfATripEndedWhileTheAnswerWasOnItsWayLeavesTheNextTripHeld() async throws {
        let trip = heldTrip()
        server.answers[trip.id] = .success(found(withheld: nil, holdReleasedAt: releasedAt, of: trip))
        var next: TripRecord?
        server.beforeAnswer = { [trips] in
            trips.endTrip()
            next = trips.startTrip(named: "Osaka", publishWhileLive: false)
        }
        await makeService().checkActiveTrip()
        XCTAssertEqual(trips.activeTrip?.id, try XCTUnwrap(next).id)
        assertHeld(try XCTUnwrap(trips.activeTrip))
    }

    // MARK: Nothing changes

    func testAStillHeldTripStaysHeld() async {
        let trip = heldTrip()
        server.answers[trip.id] = .success(found(withheld: "held", holdReleasedAt: nil, of: trip))
        await makeService().checkActiveTrip()
        XCTAssertEqual(server.asked, [trip.id])
        assertHeld(trip)
    }

    func testAHiddenHeldTripStaysHeld() async {
        let trip = heldTrip()
        server.answers[trip.id] = .success(found(withheld: "hidden", holdReleasedAt: nil, of: trip))
        await makeService().checkActiveTrip()
        assertHeld(trip)
    }

    func testAnUnknownTripStaysHeld() async {
        let trip = heldTrip()
        server.answers[trip.id] = .success(.unknown)
        await makeService().checkActiveTrip()
        assertHeld(trip)
    }

    func testNoNetworkLeavesTheTripHeld() async {
        let trip = heldTrip()
        server.answers[trip.id] = .failure(URLError(.notConnectedToInternet))
        await makeService().checkActiveTrip()
        XCTAssertEqual(server.asked, [trip.id])
        assertHeld(trip)
    }

    func testARefusedTokenLeavesTheTripHeld() async {
        let trip = heldTrip()
        server.answers[trip.id] = .failure(TripStateError.http(401, "missing or invalid bearer token"))
        await makeService().checkActiveTrip()
        assertHeld(trip)
    }

    func testAFailureOrAnUnknownTripLeavesTheActiveTripRecording() async {
        let trip = trips.startTrip(named: "Osaka", publishWhileLive: true)
        tracking.isStreaming = true
        let answers: [Result<TripServerState, Error>] = [
            .success(.unknown),
            .failure(URLError(.notConnectedToInternet)),
            .failure(TripStateError.http(401, "missing or invalid bearer token")),
            .failure(TripStateError.http(500, "internal error")),
            .success(found(withheld: nil, holdReleasedAt: nil, of: trip)),
        ]
        let service = makeService()
        for answer in answers {
            server.answers[trip.id] = answer
            await service.checkActiveTrip()
            XCTAssertEqual(trips.activeTrip?.id, trip.id)
            XCTAssertFalse(trips.isDeleted(trip.id))
        }
        XCTAssertEqual(server.asked.count, answers.count, "a trip that publishes live is asked about too")
        XCTAssertEqual(tracking.stops, 0)
        XCTAssertEqual(service.unannouncedDeletions, [])
    }

    func testNothingIsAskedWithoutAnActiveTrip() async {
        let past = trips.startTrip(named: "Kyoto")
        trips.endTrip()
        server.answers[past.id] = .success(.deleted)
        await makeService().checkActiveTrip()
        XCTAssertTrue(server.asked.isEmpty)
    }

    // MARK: Deleted on another device

    func testADeletedTripStopsRecordingWithoutAnEndAndSendsNothing() async throws {
        let trip = trips.startTrip(named: "Kyoto", at: Date(timeIntervalSince1970: 1_000))
        let sent = fixture.attempted(.photo, text: "Harbor")
        let waiting = store.create(type: .note, text: "Lunch")
        tracking.isStreaming = true
        tracking.buffer = [store.create(type: .locationStream)]
        server.answers[trip.id] = .success(.deleted)

        await makeService().checkActiveTrip()
        await tracking.lastStop?.value

        XCTAssertEqual(tracking.stops, 1)
        XCTAssertNil(trips.activeTrip)
        XCTAssertTrue(trips.isDeleted(trip.id))
        XCTAssertEqual(trips.pastTrips.map(\.id), [trip.id])
        XCTAssertEqual(trips.pastTrips.first?.endedAt, now)
        XCTAssertEqual(Set(fixture.allEvents.map(\.type)), [.photo, .note, .locationStream],
                       "no trip_end or trip_summary")

        await producer.resendDue()
        await producer.flushPending()
        XCTAssertEqual(sentTypes, [], "the last fixes and the unsent note stay on the phone")
        XCTAssertEqual(waiting.status, .pending)
        XCTAssertEqual(sent.status, .sent)
        XCTAssertEqual(producer.lastFlushSummary, "Nothing to send")
    }

    func testAPausedDeletedTripEndsWithItsPause() async {
        let trip = trips.startTrip(named: "Kyoto")
        trips.pauseTrip(trackingWasOn: true)
        server.answers[trip.id] = .success(.deleted)
        await makeService().checkActiveTrip()
        XCTAssertNil(trips.activeTrip)
        XCTAssertNil(trips.pastTrips.first?.pausedAt)
        XCTAssertEqual(tracking.starts, 0, "tracking stays off")
    }

    func testTheOwnerIsToldOnceThatTheTripWasDeleted() async {
        let trip = trips.startTrip(named: "Kyoto")
        server.answers[trip.id] = .success(.deleted)
        let service = makeService()
        await service.checkActiveTrip()
        XCTAssertEqual(service.unannouncedDeletions, ["Kyoto"])
        XCTAssertEqual(makeService().unannouncedDeletions, ["Kyoto"], "until it is seen, also after a relaunch")

        service.acknowledgeDeletion()
        XCTAssertEqual(service.unannouncedDeletions, [])
        XCTAssertEqual(makeService().unannouncedDeletions, [])
        await service.checkActiveTrip()
        XCTAssertEqual(server.asked, [trip.id], "the deleted trip is no longer active")
        XCTAssertEqual(service.unannouncedDeletions, [])
    }

    func testATripEndedWhileTheAnswerWasOnItsWayIsOnlyMarked() async {
        let trip = trips.startTrip(named: "Kyoto")
        tracking.isStreaming = true
        server.answers[trip.id] = .success(.deleted)
        server.beforeAnswer = { [trips] in trips.endTrip() }
        let service = makeService()
        await service.checkActiveTrip()
        XCTAssertTrue(trips.isDeleted(trip.id))
        XCTAssertEqual(tracking.stops, 0, "the end on this phone handled tracking")
        XCTAssertEqual(service.unannouncedDeletions, [])
    }

    // MARK: Past trips, from the Outbox

    private func pastTrip(named name: String) -> TripRecord {
        let trip = trips.startTrip(named: name)
        trips.endTrip()
        return trip
    }

    func testEachPastTripIsAskedAboutOncePerLaunch() async {
        let kyoto = pastTrip(named: "Kyoto")
        let osaka = pastTrip(named: "Osaka")
        let fromEventsOnly = UUID()
        server.answers[kyoto.id] = .success(.deleted)
        server.answers[osaka.id] = .success(found(withheld: nil, holdReleasedAt: nil, of: osaka))
        server.answers[fromEventsOnly] = .success(.deleted)
        let service = makeService()

        await service.checkPastTrips([kyoto.id, osaka.id, fromEventsOnly], for: .outbox)
        await service.checkPastTrips([kyoto.id, osaka.id, fromEventsOnly], for: .outbox)

        XCTAssertEqual(server.asked.count, 3)
        XCTAssertEqual(Set(server.asked), [kyoto.id, osaka.id, fromEventsOnly])
        XCTAssertEqual(trips.deletedTripIDs, [kyoto.id, fromEventsOnly])
        XCTAssertEqual(service.unannouncedDeletions, [], "only the active trip's deletion is announced")

        await makeService().checkPastTrips([kyoto.id, osaka.id], for: .outbox)
        XCTAssertEqual(server.asked.suffix(1), [osaka.id], "the next launch asks again, except about deleted trips")
    }

    func testTheActiveTripIsLeftToItsOwnCheck() async {
        let trip = trips.startTrip(named: "Kyoto")
        server.answers[trip.id] = .success(.deleted)
        await makeService().checkPastTrips([trip.id], for: .outbox)
        XCTAssertTrue(server.asked.isEmpty)
        XCTAssertEqual(trips.activeTrip?.id, trip.id)
    }

    func testAFailureOrAnUnknownPastTripChangesNothing() async {
        let kyoto = pastTrip(named: "Kyoto")
        let osaka = pastTrip(named: "Osaka")
        let nara = pastTrip(named: "Nara")
        server.answers[kyoto.id] = .failure(URLError(.notConnectedToInternet))
        server.answers[osaka.id] = .success(.unknown)
        server.answers[nara.id] = .failure(TripStateError.http(401, "missing or invalid bearer token"))
        await makeService().checkPastTrips([kyoto.id, osaka.id, nara.id], for: .outbox)
        XCTAssertEqual(server.asked.count, 3)
        XCTAssertEqual(trips.deletedTripIDs, [])
    }

    func testAPastTripIsAskedAboutUntilTheServerHasAnswered() async {
        let trip = pastTrip(named: "Kyoto")
        let service = makeService()
        let failures: [Error] = [URLError(.notConnectedToInternet), TripStateError.notConfigured,
                                 TripStateError.http(401, nil), TripStateError.http(503, nil)]
        for (index, failure) in failures.enumerated() {
            server.answers[trip.id] = .failure(failure)
            await service.checkPastTrips([trip.id], for: .outbox)
            XCTAssertEqual(server.asked.count, index + 1, "\(failure)")
        }
        server.answers[trip.id] = .success(.unknown)
        for _ in 0..<2 { await service.checkPastTrips([trip.id], for: .outbox) }
        XCTAssertEqual(server.asked.count, failures.count + 1)
    }

    func testADeletedPastTripsEventsAreNotSent() async {
        let trip = pastTrip(named: "Kyoto")
        let note = store.create(type: .note, text: "Lunch", trip: .fixed(trip.id))
        server.answers[trip.id] = .success(.deleted)
        await makeService().checkPastTrips([trip.id], for: .outbox)
        await producer.flushPending()
        XCTAssertEqual(sentTypes, [])
        XCTAssertEqual(note.status, .pending)
    }
}

/// Answers `TripStateFetching` from a table, and records what it was asked.
@MainActor
final class FakeTripServer: TripStateFetching {
    /// The answer for each trip. A trip without one gets a network error.
    var answers: [UUID: Result<TripServerState, Error>] = [:]
    private(set) var asked: [UUID] = []
    /// Runs before the next answer, then clears.
    var beforeAnswer: (() -> Void)?

    func state(of tripId: UUID) async throws -> TripServerState {
        asked.append(tripId)
        let hook = beforeAnswer
        beforeAnswer = nil
        hook?()
        return try (answers[tripId] ?? .failure(URLError(.notConnectedToInternet))).get()
    }
}

/// Location tracking that hands its buffered fixes to the producer when it
/// stops, as `LocationStreamEngine` does.
@MainActor
private final class FakeTripTracking: TripTracking {
    var isStreaming = false
    var isHoldingPosition = false
    /// Fixes saved and waiting for the next batch.
    var buffer: [Event] = []
    weak var producer: EventProducer?
    private(set) var starts = 0
    private(set) var stops = 0
    private(set) var lastStop: Task<Void, Never>?

    func start() {
        starts += 1
        isStreaming = true
    }

    func stop() -> Task<Void, Never>? {
        guard isStreaming else { return nil }
        stops += 1
        isStreaming = false
        let batch = buffer
        buffer = []
        lastStop = Task { await producer?.trySendBatch(batch) }
        return lastStop
    }
}

/// `XCTAssertThrowsError` for an async expression.
func XCTAssertThrowsErrorAsync<T>(_ expression: @autoclosure () async throws -> T,
                                  file: StaticString = #filePath, line: UInt = #line,
                                  _ handler: (Error) -> Void = { _ in }) async {
    do {
        _ = try await expression()
        XCTFail("no error was thrown", file: file, line: line)
    } catch {
        handler(error)
    }
}
