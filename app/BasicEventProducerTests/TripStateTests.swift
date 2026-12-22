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
/// opens the trip's page in the Blog tab, and anything else leaves the trip
/// as it was.
@MainActor
final class TripStateServiceTests: XCTestCase {
    private var fixture: StoreFixture!
    private var server: FakeTripServer!
    private let blog = URL(string: "https://blog.example.com")!
    private let releasedAt = Date(timeIntervalSince1970: 1_797_848_130)

    private var trips: TripManager { fixture.trips }

    override func setUp() async throws {
        fixture = try StoreFixture()
        server = FakeTripServer()
    }

    private func makeService() -> TripStateService {
        TripStateService(trips: trips, client: server)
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

    func testNothingIsAskedWithoutAHeldTrip() async {
        await makeService().checkActiveTrip()
        trips.startTrip(named: "Osaka", publishWhileLive: true)
        await makeService().checkActiveTrip()
        XCTAssertTrue(server.asked.isEmpty)
    }
}

/// Answers `TripStateFetching` from a table, and records what it was asked.
@MainActor
final class FakeTripServer: TripStateFetching {
    /// The answer for each trip. A trip without one gets a network error.
    var answers: [UUID: Result<TripServerState, Error>] = [:]
    private(set) var asked: [UUID] = []

    func state(of tripId: UUID) async throws -> TripServerState {
        asked.append(tripId)
        return try (answers[tripId] ?? .failure(URLError(.notConnectedToInternet))).get()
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
