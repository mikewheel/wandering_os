import CoreLocation
import XCTest
@testable import BasicEventProducer

/// Pausing, resuming and ending a trip: what each does to location tracking,
/// the order its events reach the server in, and the place its marker carries.
@MainActor
final class TripLifecycleTests: XCTestCase {
    private var now = Date(timeIntervalSince1970: 100_000)
    private var fixture: StoreFixture!
    private var tracking: FakeTracking!
    private var producer: EventProducer!
    /// Event types of every request the server has answered, in order.
    private var requests: [[String]] = []
    /// The server holds its answer to a request carrying this event type until
    /// the test resumes `heldAnswer`. Cancelling the task that waits for the
    /// answer cuts the request short, as it does a `URLSession` request.
    private var answerLater: String?
    private var heldAnswer: CheckedContinuation<Void, Error>?
    /// Event types whose requests the server refuses with a 503.
    private var failing: Set<String> = []
    /// The newest fix in hand.
    private var known: CLLocation?
    /// What a request for a new fix returns.
    private var fresh: CLLocation?
    private var fixRequests = 0
    /// While set, a request for a new fix waits until the test resumes `fixAnswer`.
    private var answerFixRequestsLater = false
    private var fixAnswer: CheckedContinuation<CLLocation?, Never>?
    private var zones: [PrivacyZone] = []

    private var store: EventStore { fixture.store }
    private var trips: TripManager { fixture.trips }

    override func setUp() async throws {
        fixture = try StoreFixture()
        fixture.settings.produceURLString = "https://example.test/v1/produce"
        let tracking = FakeTracking()
        producer = EventProducer(settings: fixture.settings, store: fixture.store,
                                 network: { NetworkStatus(isOnline: true, isExpensive: false) },
                                 transport: { [unowned self] _, body, _ in try await respond(to: body) },
                                 now: { [unowned self] in now })
        producer.bufferedFixIDs = { Set(tracking.buffer.map(\.id)) }
        tracking.producer = producer
        self.tracking = tracking
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-3_600))
    }

    private var lifecycle: TripLifecycle {
        TripLifecycle(trips: trips, store: store, producer: producer, tracking: tracking,
                      latestFix: { [unowned self] in known },
                      requestFix: { [unowned self] in await requestFix() },
                      filter: { [unowned self] in ZoneFilter(zones: zones) },
                      now: { [unowned self] in now })
    }

    /// Stands in for `LocationService.currentLocation`: a fix it finds also
    /// becomes the newest fix in hand, as `LocationService.latest` does.
    private func requestFix() async -> CLLocation? {
        fixRequests += 1
        var found = fresh
        if answerFixRequestsLater { found = await withCheckedContinuation { fixAnswer = $0 } }
        if let found { known = found }
        return found
    }

    private func fix(age: TimeInterval, latitude: Double = 35.6586, accuracy: Double = 6) -> CLLocation {
        CLLocation(coordinate: CLLocationCoordinate2D(latitude: latitude, longitude: 139.7454),
                   altitude: 40, horizontalAccuracy: accuracy, verticalAccuracy: 3,
                   timestamp: now.addingTimeInterval(-age))
    }

    private func respond(to body: Data) async throws -> (Data, URLResponse) {
        let types = try Self.types(in: body)
        if let answerLater, types.contains(answerLater) {
            try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { heldAnswer = $0 }
            } onCancel: {
                Task { @MainActor in self.cutHeldAnswerShort() }
            }
        }
        requests.append(types)
        let status = types.contains(where: failing.contains) ? 503 : 202
        return (Data("{}".utf8), HTTPURLResponse.stub(status))
    }

    private func cutHeldAnswerShort() {
        let answer = heldAnswer
        heldAnswer = nil
        answer?.resume(throwing: URLError(.cancelled))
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
    /// answers only when the test resumes `heldAnswer`.
    private func trackWithASlowLastBatch() {
        tracking.isStreaming = true
        tracking.buffer = [store.create(type: .locationStream)]
        answerLater = "location_stream"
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

    func testThePauseRunsFromThePauseMarkerToTheResumeMarker() async throws {
        await lifecycle.pause()?.value
        let pausedAt = now
        now += 600
        await lifecycle.resume()?.value

        XCTAssertEqual(trips.activeTrip?.endedPauses, [DateInterval(start: pausedAt, end: now)])
        XCTAssertEqual(try event(.tripResume).createdAt, now)
    }

    func testEndingAPausedTripClosesThePauseAtTheEnd() async throws {
        await lifecycle.pause()?.value
        let pausedAt = now
        now += 600
        await lifecycle.end()?.value

        XCTAssertEqual(trips.pastTrips.last?.endedPauses, [DateInterval(start: pausedAt, end: now)])
    }

    func testNothingHappensOutOfTurn() async throws {
        XCTAssertNil(lifecycle.resume(), "not paused")
        await lifecycle.pause()?.value
        XCTAssertNil(lifecycle.pause(), "already paused")
        now += 60
        await lifecycle.end()?.value

        tracking.start()   // switched on by hand, with no trip
        XCTAssertNil(lifecycle.end(), "no trip")
        XCTAssertNil(lifecycle.pause(), "no trip")
        XCTAssertNil(lifecycle.resume(), "no trip")
        XCTAssertTrue(tracking.isStreaming, "tracking without a trip runs until it is switched off")
        XCTAssertEqual(fixture.allEvents.map(\.type), [.tripPause, .tripEnd])
        XCTAssertEqual(requests, [["trip_pause"], ["trip_end"]])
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
        await yield { heldAnswer != nil }
        for _ in 0..<20 { await Task.yield() }
        XCTAssertEqual(try event(.tripEnd).status, .pending, "nothing follows the fixes until the server has them")

        heldAnswer?.resume()
        await ending?.value
        XCTAssertEqual(requests, [["location_stream"], ["trip_summary"], ["trip_end"]])
    }

    func testTheLastFixesReachTheServerBeforeThePause() async throws {
        trackWithASlowLastBatch()
        let pausing = lifecycle.pause()
        await yield { heldAnswer != nil }
        for _ in 0..<20 { await Task.yield() }
        XCTAssertEqual(try event(.tripPause).status, .pending)

        heldAnswer?.resume()
        await pausing?.value
        XCTAssertEqual(requests, [["location_stream"], ["trip_pause"]])
    }

    func testATripEndWaitsForABatchAlreadyOnItsWay() async throws {
        tracking.isStreaming = true
        answerLater = "location_stream"
        // Flushed a moment before the tap, by a capture: tracking holds nothing more.
        let flushed = store.create(type: .locationStream)
        let captureFlush = Task { await producer.trySendBatch([flushed]) }
        await yield { heldAnswer != nil }

        let ending = lifecycle.end()
        for _ in 0..<20 { await Task.yield() }
        XCTAssertEqual(try event(.tripEnd).status, .pending, "the batch has no answer yet")

        heldAnswer?.resume()
        await captureFlush.value
        await ending?.value
        XCTAssertEqual(requests, [["location_stream"], ["trip_end"]])
    }

    func testATripEndWaitsForTheBatchTheFlushTimerIsSending() async throws {
        trackWithASlowLastBatch()
        tracking.flushOnTimer()
        await yield { heldAnswer != nil }

        // Stopping tracking cancels the flush timer while its batch waits for an answer.
        let ending = lifecycle.end()
        for _ in 0..<20 { await Task.yield() }
        XCTAssertEqual(try event(.tripEnd).status, .pending, "the batch has no answer yet")

        heldAnswer?.resume()
        await ending?.value
        XCTAssertEqual(requests, [["location_stream"], ["trip_end"]])
    }

    func testTheLastFixesComeFirstWhenAnAutomaticPassStartsAsTrackingStops() async throws {
        trackWithASlowLastBatch()
        let ending = lifecycle.end()
        // Queued behind tracking's flush, as when the app becomes active or a backoff ends.
        let pass = Task { await producer.resendDue() }
        await yield { heldAnswer != nil }
        for _ in 0..<20 { await Task.yield() }
        XCTAssertEqual(try event(.tripEnd).status, .pending, "the fixes have no answer yet")

        heldAnswer?.resume()
        await pass.value
        await ending?.value
        XCTAssertEqual(requests, [["location_stream"], ["trip_end"]])
    }

    func testATripEndWaitsForFixesAnAutomaticPassIsSending() async throws {
        answerLater = "location_stream"
        store.create(type: .locationStream)   // left over from a batch that failed earlier
        let pass = Task { await producer.resendDue() }
        await yield { heldAnswer != nil }

        let ending = lifecycle.end()
        for _ in 0..<20 { await Task.yield() }
        XCTAssertEqual(try event(.tripEnd).status, .pending, "the fixes have no answer yet")

        heldAnswer?.resume()
        await pass.value
        await ending?.value
        XCTAssertEqual(requests, [["location_stream"], ["trip_end"]])
    }

    /// A route can hold hundreds of points, and the server takes them after
    /// the end as well as before it.
    func testATripEndDoesNotWaitForTheRouteOfAWorkout() async throws {
        answerLater = "location_stream"
        store.create(type: .locationStream, metadata: ["source": "apple_watch"], capturedHere: false)
        let pass = Task { await producer.resendDue() }
        await yield { heldAnswer != nil }

        let ending = lifecycle.end()
        await yield { !requests.isEmpty }
        XCTAssertEqual(requests, [["trip_end"]])

        heldAnswer?.resume()
        await pass.value
        await ending?.value
        XCTAssertEqual(requests, [["trip_end"], ["location_stream"]])
    }

    func testAnAutomaticPassLeavesTheTripEndUntilTheLastFixesAreIn() async throws {
        trackWithASlowLastBatch()
        let ending = lifecycle.end()
        await yield { heldAnswer != nil }
        await producer.resendDue()
        XCTAssertEqual(try event(.tripEnd).status, .pending)

        heldAnswer?.resume()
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

    func testAnAutomaticPassLeavesTheSummaryToGoOutJustBeforeTheEnd() async throws {
        answerFixRequestsLater = true
        let ending = lifecycle.end(summary: "Good trip")

        await yield { fixAnswer != nil }
        await producer.resendDue()
        XCTAssertEqual(try event(.tripSummary).status, .pending,
                       "sent now, it could still be on its way when the end goes out")

        fixAnswer?.resume(returning: nil)
        await ending?.value
        XCTAssertEqual(requests, [["trip_summary"], ["trip_end"]])
    }

    func testAnAutomaticPassLeavesTheEndUntilTheSummaryHasAnAnswer() async throws {
        answerLater = "trip_summary"
        let ending = lifecycle.end(summary: "Good trip")

        await yield { heldAnswer != nil }
        await producer.resendDue()
        XCTAssertEqual(try event(.tripEnd).status, .pending,
                       "sent now, it could reach the server before its summary")

        heldAnswer?.resume()
        await ending?.value
        XCTAssertEqual(requests, [["trip_summary"], ["trip_end"]])
    }

    func testABlankSummarySendsOnlyTheTripEnd() async throws {
        await lifecycle.end(summary: "  \n")?.value
        XCTAssertEqual(requests, [["trip_end"]])
        XCTAssertEqual(try event(.tripEnd).createdAt, now)
    }

    func testWithAutoSendOffOnlyTheSummaryAndTheEndGoOut() async throws {
        fixture.settings.autoSend = false
        tracking.isStreaming = true
        let lastFix = store.create(type: .locationStream)
        tracking.buffer = [lastFix]
        await lifecycle.pause()?.value
        XCTAssertEqual(try event(.tripPause).status, .pending)

        await lifecycle.end(summary: "Done")?.value
        XCTAssertEqual(requests, [["trip_summary"], ["trip_end"]])
        XCTAssertEqual(lastFix.status, .pending, "kept on the phone, as auto-send off keeps every capture")
    }

    // MARK: Sends that fail

    func testATripEndWhoseSendFailedGoesOutWithALaterAutomaticPass() async throws {
        failing = ["trip_summary", "trip_end"]
        await lifecycle.end(summary: "Good trip")?.value
        XCTAssertEqual(try event(.tripSummary).status, .failed)
        XCTAssertEqual(try event(.tripEnd).status, .failed)

        failing = []
        now += RetryPolicy.maxDelay
        await producer.resendDue()
        XCTAssertEqual(try event(.tripSummary).status, .sent)
        XCTAssertEqual(try event(.tripEnd).status, .sent, "no longer kept back from automatic passes")
    }

    func testAFailedLastBatchDoesNotKeepTheTripEndBack() async throws {
        tracking.isStreaming = true
        let lastFix = store.create(type: .locationStream)
        tracking.buffer = [lastFix]
        failing = ["location_stream"]

        await lifecycle.end()?.value
        XCTAssertEqual(requests, [["location_stream"], ["trip_end"]])
        XCTAssertEqual(lastFix.status, .failed, "retried after its backoff")
        XCTAssertEqual(try event(.tripEnd).status, .sent)
    }

    // MARK: The place a marker carries

    func testOnlyRestingTrackingHoldsThePosition() {
        XCTAssertTrue(LocationStreamEngine.holdsPosition(phase: .camped, stationary: false))
        XCTAssertTrue(LocationStreamEngine.holdsPosition(phase: .streaming, stationary: true))
        XCTAssertFalse(LocationStreamEngine.holdsPosition(phase: .streaming, stationary: false))
        XCTAssertFalse(LocationStreamEngine.holdsPosition(phase: .idle, stationary: true))
    }

    func testAMarkerReusesARecentFix() async throws {
        known = fix(age: CaptureLocationPolicy.maxFixAge)
        await lifecycle.pause()?.value

        let marker = try event(.tripPause)
        XCTAssertEqual(marker.latitude, 35.6586)
        XCTAssertEqual(marker.longitude, 139.7454)
        XCTAssertEqual(marker.horizontalAccuracy, 6)
        XCTAssertEqual(marker.createdAt, now)
        XCTAssertEqual(fixRequests, 0, "no radio wake")
    }

    func testAPauseReusesAnOldFixWhileTrackingHoldsThePosition() async throws {
        known = fix(age: 2 * 3_600)
        tracking.isStreaming = true
        tracking.isHoldingPosition = true   // forgotten when tracking stops, as in the engine

        await lifecycle.pause()?.value
        XCTAssertEqual(try event(.tripPause).latitude, 35.6586)
        XCTAssertEqual(fixRequests, 0)
    }

    func testATripEndReusesAnOldFixWhileTrackingHoldsThePosition() async throws {
        known = fix(age: 2 * 3_600)
        tracking.isStreaming = true
        tracking.isHoldingPosition = true

        await lifecycle.end()?.value
        XCTAssertEqual(try event(.tripEnd).latitude, 35.6586)
        XCTAssertEqual(fixRequests, 0)
    }

    func testAMarkerAsksForAFixWhenTheOneInHandIsOld() async throws {
        known = fix(age: CaptureLocationPolicy.maxFixAge + 1)
        fresh = fix(age: -3, latitude: 35.0)
        await lifecycle.pause()?.value
        // Ten minutes on, the fix the pause found is old too.
        now += 600
        fresh = fix(age: -3, latitude: 35.1)
        await lifecycle.resume()?.value
        now += 600
        fresh = fix(age: -3, latitude: 35.2)
        await lifecycle.end()?.value

        XCTAssertEqual(try event(.tripPause).latitude, 35.0)
        XCTAssertEqual(try event(.tripResume).latitude, 35.1)
        XCTAssertEqual(try event(.tripEnd).latitude, 35.2)
        XCTAssertEqual(fixRequests, 3)
    }

    func testAMarkerGoesOutWithoutAPlaceWhenNoFixArrives() async throws {
        await lifecycle.end()?.value
        let marker = try event(.tripEnd)
        XCTAssertNil(marker.coordinate)
        XCTAssertEqual(marker.status, .sent)
        XCTAssertEqual(fixRequests, 1)
    }

    func testAVagueNewFixIsLeftOut() async throws {
        fresh = fix(age: 0, accuracy: 1_414)
        await lifecycle.end()?.value
        XCTAssertNil(try event(.tripEnd).coordinate)
    }

    func testAVagueFixInHandIsNotReused() async throws {
        known = fix(age: 10, accuracy: 1_414)
        fresh = fix(age: -3, latitude: 35.0)
        await lifecycle.pause()?.value
        XCTAssertEqual(try event(.tripPause).latitude, 35.0, "a recent but vague fix")

        known = fix(age: 2 * 3_600, accuracy: 1_414)
        tracking.isStreaming = true
        tracking.isHoldingPosition = true
        fresh = fix(age: -3, latitude: 35.1)
        await lifecycle.end()?.value
        XCTAssertEqual(try event(.tripEnd).latitude, 35.1, "a held but vague fix")
        XCTAssertEqual(fixRequests, 2)
    }

    func testAVagueFixFoundAsTheEndSheetOpensIsLeftOut() async throws {
        // The sheet's request finds only a cell-tower fix, which becomes the fix in hand.
        fresh = fix(age: 0, accuracy: 1_414)
        await lifecycle.warmUp()
        now += 20   // the summary is typed
        await lifecycle.end()?.value
        XCTAssertNil(try event(.tripEnd).coordinate)
        XCTAssertEqual(fixRequests, 2, "the end asks for a better fix")
    }

    func testAVagueFixAPauseLeftOutIsNotReusedOnResume() async throws {
        fresh = fix(age: 0, accuracy: 1_414)
        await lifecycle.pause()?.value
        now += 30
        await lifecycle.resume()?.value
        XCTAssertNil(try event(.tripPause).coordinate)
        XCTAssertNil(try event(.tripResume).coordinate)
    }

    func testAMarkerInsideAZoneCarriesNoCoordinates() async throws {
        zones = [PrivacyZone(name: "Hotel", lat: 35.6586, lon: 139.7454, kind: .lodging)]
        known = fix(age: 10)
        await lifecycle.pause()?.value
        await lifecycle.resume()?.value
        known = nil
        fresh = fix(age: 0)
        await lifecycle.end()?.value

        for type in [EventType.tripPause, .tripResume, .tripEnd] {
            let marker = try event(type)
            XCTAssertEqual(marker.status, .sent, "the marker itself still goes out")
            XCTAssertNil(marker.coordinate, type.rawValue)
            XCTAssertNil(marker.metadata["altitude"])
        }
    }

    func testAMarkerIsSavedAtOnceAndKeptBackUntilItsPlaceArrives() async throws {
        answerFixRequestsLater = true
        let ending = lifecycle.end()
        XCTAssertFalse(trips.hasActiveTrip, "the trip is over before anything is awaited")
        let marker = try event(.tripEnd)

        await yield { fixAnswer != nil }
        await producer.resendDue()
        XCTAssertEqual(marker.status, .pending, "an automatic pass leaves it until its place is known")

        fixAnswer?.resume(returning: fix(age: -4))
        await ending?.value
        XCTAssertEqual(marker.status, .sent)
        XCTAssertNotNil(marker.coordinate)
    }

    func testAMarkerSentByHandMeanwhileStaysAsItWasSent() async throws {
        answerFixRequestsLater = true
        let pausing = lifecycle.pause()
        let marker = try event(.tripPause)

        await yield { fixAnswer != nil }
        await producer.flushPending()   // "Send all" does not wait for the place
        XCTAssertEqual(marker.status, .sent)

        fixAnswer?.resume(returning: fix(age: -4))
        await pausing?.value
        XCTAssertNil(marker.coordinate, "the copy on the phone matches what the server has")
        XCTAssertEqual(requests, [["trip_pause"]])
    }

    func testWarmUpAsksForAFixOnlyWhenAMarkerWouldWait() async {
        known = fix(age: 10)
        await lifecycle.warmUp()
        XCTAssertEqual(fixRequests, 0)

        known = fix(age: 600)
        await lifecycle.warmUp()
        XCTAssertEqual(fixRequests, 1)

        tracking.isStreaming = true
        tracking.isHoldingPosition = true
        await lifecycle.warmUp()
        XCTAssertEqual(fixRequests, 1, "a held position needs no new fix")
    }
}

/// Stands in for `LocationStreamEngine`: it holds fixes for the next batch
/// and sends them from its flush timer, or in a task of its own when it
/// stops. Stopping cancels the timer and forgets a held position.
@MainActor
private final class FakeTracking: TripTracking {
    var isStreaming = false
    var isHoldingPosition = false
    /// Fixes saved and waiting for the next batch.
    var buffer: [Event] = []
    weak var producer: EventProducer?
    private(set) var starts = 0
    private(set) var stops = 0
    private var flushTimer: Task<Void, Never>?

    func start() {
        starts += 1
        isStreaming = true
    }

    /// Sends the buffer from the timer's task, as the engine's 60 s flush does.
    func flushOnTimer() {
        flushTimer = Task {
            let batch = buffer
            buffer = []
            await producer?.trySendBatch(batch)
        }
    }

    func stop() -> Task<Void, Never>? {
        guard isStreaming else { return nil }
        stops += 1
        isStreaming = false
        isHoldingPosition = false
        flushTimer?.cancel()
        flushTimer = nil
        return Task {
            // Starts after the caller has gone on, as the engine's flush task
            // can, so only the wait on this task keeps the fixes first.
            await Task.yield()
            let batch = buffer
            buffer = []
            guard !batch.isEmpty else { return }
            await producer?.trySendBatch(batch)
        }
    }
}
