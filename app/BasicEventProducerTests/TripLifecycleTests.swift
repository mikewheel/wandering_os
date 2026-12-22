import CoreLocation
import XCTest
@testable import BasicEventProducer

/// Pausing, resuming and ending a trip: what each does to location tracking,
/// and the order its events reach the server in.
@MainActor
final class TripLifecycleTests: XCTestCase {
    private var now = Date(timeIntervalSince1970: 100_000)
    private var fixture: StoreFixture!
    private var tracking: FakeTracking!
    private var producer: EventProducer!
    /// Event types of every request the server has answered, in order.
    private var requests: [[String]] = []
    /// While set, the server holds its answer to a batch of fixes until the
    /// test resumes `fixesAnswer`.
    private var answerFixesLater = false
    private var fixesAnswer: CheckedContinuation<Void, Never>?

    private var store: EventStore { fixture.store }
    private var trips: TripManager { fixture.trips }

    override func setUp() async throws {
        fixture = try StoreFixture()
        fixture.settings.produceURLString = "https://example.test/v1/produce"
        let tracking = FakeTracking()
        producer = EventProducer(settings: fixture.settings, store: fixture.store,
                                 network: { NetworkStatus(isOnline: true, isExpensive: false) },
                                 transport: { [unowned self] _, body, _ in try await respond(to: body) })
        producer.bufferedFixIDs = { Set(tracking.buffer.map(\.id)) }
        tracking.producer = producer
        self.tracking = tracking
        trips.startTrip(named: "Kyoto", at: now.addingTimeInterval(-3_600))
    }

    private var lifecycle: TripLifecycle {
        TripLifecycle(trips: trips, store: store, producer: producer, tracking: tracking,
                      latestFix: { nil },
                      filter: { ZoneFilter(zones: []) },
                      now: { [unowned self] in now })
    }

    private func respond(to body: Data) async throws -> (Data, URLResponse) {
        let types = try Self.types(in: body)
        if answerFixesLater, types.contains("location_stream") {
            await withCheckedContinuation { fixesAnswer = $0 }
        }
        requests.append(types)
        return (Data("{}".utf8), HTTPURLResponse.stub(202))
    }

    /// Event types in the `event` or `events` part of a multipart body.
    private static func types(in body: Data) throws -> [String] {
        let parts = String(decoding: body, as: UTF8.self).components(separatedBy: "\r\n\r\n")
        let json = try XCTUnwrap(parts.dropFirst().first?.components(separatedBy: "\r\n").first)
        let object = try JSONSerialization.jsonObject(with: Data(json.utf8))
        let envelopes = try (object as? [[String: Any]]) ?? [XCTUnwrap(object as? [String: Any])]
        return envelopes.compactMap { $0["type"] as? String }
    }

    private func event(_ type: EventType) throws -> Event {
        try XCTUnwrap(fixture.allEvents.first { $0.type == type }, "no \(type.rawValue) was saved")
    }

    /// Lets other tasks run until `condition` holds.
    private func yield(until condition: () -> Bool) async {
        for _ in 0..<1_000 where !condition() { await Task.yield() }
    }

    /// Tracking is on and holds one fix for its next batch, which the server
    /// answers only when the test resumes `fixesAnswer`.
    private func trackWithASlowLastBatch() {
        tracking.isStreaming = true
        tracking.buffer = [store.create(type: .locationStream)]
        answerFixesLater = true
    }

    // MARK: Tracking

    func testEndingATripStopsTracking() async throws {
        tracking.isStreaming = true
        await lifecycle.end()?.value
        XCTAssertFalse(tracking.isStreaming)
        XCTAssertEqual(tracking.stops, 1)
        XCTAssertFalse(trips.hasActiveTrip)
    }

    func testPauseStopsTrackingAndResumeRestartsIt() async throws {
        tracking.isStreaming = true
        await lifecycle.pause()?.value
        XCTAssertFalse(tracking.isStreaming)
        XCTAssertTrue(trips.isPaused)

        await lifecycle.resume()?.value
        XCTAssertTrue(tracking.isStreaming)
        XCTAssertFalse(trips.isPaused)
        XCTAssertEqual(requests, [["trip_pause"], ["trip_resume"]])
    }

    func testResumeLeavesTrackingOffWhenItWasOff() async throws {
        await lifecycle.pause()?.value
        await lifecycle.resume()?.value
        XCTAssertEqual(tracking.starts, 0)
    }

    func testNothingHappensOutOfTurn() async throws {
        XCTAssertNil(lifecycle.resume(), "not paused")
        await lifecycle.pause()?.value
        XCTAssertNil(lifecycle.pause(), "already paused")
        await lifecycle.end()?.value

        tracking.start()   // switched on by hand, with no trip
        XCTAssertNil(lifecycle.end(), "no trip")
        XCTAssertNil(lifecycle.pause(), "no trip")
        XCTAssertNil(lifecycle.resume(), "no trip")
        XCTAssertTrue(tracking.isStreaming, "tracking without a trip runs until it is switched off")
        XCTAssertEqual(Set(fixture.allEvents.map(\.type)), [.tripPause, .tripEnd])
    }

    func testEveryMarkerAsksForTimeToFinish() async throws {
        var names: [String] = []
        producer.keepAwake = { name, _ in names.append(name) }
        await lifecycle.pause()?.value
        await lifecycle.resume()?.value
        await lifecycle.end()?.value
        XCTAssertEqual(names, ["Trip pause", "Trip resume", "Trip end"])
    }

    // MARK: The last fixes come first

    func testTheLastFixesReachTheServerBeforeTheTripEnd() async throws {
        trackWithASlowLastBatch()
        let ending = lifecycle.end(summary: "Good trip")
        await yield { fixesAnswer != nil }
        for _ in 0..<20 { await Task.yield() }
        XCTAssertEqual(try event(.tripEnd).status, .pending, "nothing follows the fixes until the server has them")

        fixesAnswer?.resume()
        await ending?.value
        XCTAssertEqual(requests, [["location_stream"], ["trip_summary"], ["trip_end"]])
    }

    func testTheLastFixesReachTheServerBeforeThePause() async throws {
        trackWithASlowLastBatch()
        let pausing = lifecycle.pause()
        await yield { fixesAnswer != nil }
        for _ in 0..<20 { await Task.yield() }
        XCTAssertEqual(try event(.tripPause).status, .pending)

        fixesAnswer?.resume()
        await pausing?.value
        XCTAssertEqual(requests, [["location_stream"], ["trip_pause"]])
    }

    func testAnAutomaticPassLeavesTheTripEndUntilTheLastFixesAreIn() async throws {
        trackWithASlowLastBatch()
        let ending = lifecycle.end()
        await yield { fixesAnswer != nil }
        await producer.resendDue()
        XCTAssertEqual(try event(.tripEnd).status, .pending)

        fixesAnswer?.resume()
        await ending?.value
        XCTAssertEqual(requests, [["location_stream"], ["trip_end"]])
    }

    // MARK: Ending

    func testTheSummaryAndTheEndCarryTheTripAndKeepTheirOrder() async throws {
        // Half a millisecond past a whole one: wire times are rounded to the
        // millisecond, so here a 1 ms step would give both events the same one.
        now = Date(timeIntervalSince1970: 1_800_000_000 + 4.5 / 1_000)
        XCTAssertEqual(Formatters.iso(now), Formatters.iso(now.addingTimeInterval(0.001)))
        let trip = try XCTUnwrap(trips.activeTrip)

        await lifecycle.end(summary: "  Good trip \n")?.value

        let summary = try event(.tripSummary)
        let end = try event(.tripEnd)
        XCTAssertEqual(summary.text, "Good trip")
        XCTAssertEqual([summary.tripId, end.tripId], [trip.id, trip.id])
        XCTAssertLessThan(EnvelopeBuilder.envelope(for: summary).createdAt,
                          EnvelopeBuilder.envelope(for: end).createdAt)
        XCTAssertEqual(trips.pastTrips.last?.endedAt, end.createdAt)
        XCTAssertEqual(requests, [["trip_summary"], ["trip_end"]])
    }

    func testABlankSummarySendsOnlyTheTripEnd() async throws {
        await lifecycle.end(summary: "  \n")?.value
        XCTAssertEqual(requests, [["trip_end"]])
        XCTAssertEqual(try event(.tripEnd).createdAt, now)
    }

    func testTheTripEndGoesOutWithAutoSendOffAndAPauseDoesNot() async throws {
        fixture.settings.autoSend = false
        await lifecycle.pause()?.value
        XCTAssertEqual(try event(.tripPause).status, .pending)

        await lifecycle.end(summary: "Done")?.value
        XCTAssertEqual(requests, [["trip_summary"], ["trip_end"]])
    }
}

/// Stands in for `LocationStreamEngine`: it holds fixes for the next batch and
/// sends them in a task of its own when it stops.
@MainActor
private final class FakeTracking: TripTracking {
    var isStreaming = false
    /// Fixes saved and waiting for the next batch.
    var buffer: [Event] = []
    weak var producer: EventProducer?
    private(set) var starts = 0
    private(set) var stops = 0

    func start() {
        starts += 1
        isStreaming = true
    }

    func stop() -> Task<Void, Never>? {
        guard isStreaming else { return nil }
        stops += 1
        isStreaming = false
        return Task {
            let batch = buffer
            buffer = []
            guard !batch.isEmpty else { return }
            await producer?.trySendBatch(batch)
        }
    }
}
