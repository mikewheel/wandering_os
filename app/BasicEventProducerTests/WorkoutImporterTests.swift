import XCTest
@testable import BasicEventProducer

/// Stands in for HealthKit: returns the batches a test queues, in order, and
/// records what the importer asked for.
@MainActor
final class FakeWorkoutSource: WorkoutSource {
    var isAvailable = true
    /// Thrown by the next access request, when set.
    var accessError: Error?
    /// What the next reads return; an empty batch once these run out.
    var batches: [Result<WorkoutBatch, Error>] = []
    private(set) var accessRequests = 0
    private(set) var reads: [(since: Date, anchor: Data?)] = []

    func requestAccess() async throws {
        accessRequests += 1
        if let accessError { throw accessError }
    }

    func workouts(since: Date, anchor: Data?) async throws -> WorkoutBatch {
        reads.append((since, anchor))
        // Lets other work run, as a real read does.
        await Task.yield()
        guard !batches.isEmpty else { return WorkoutBatch(samples: [], anchor: nil) }
        return try batches.removeFirst().get()
    }
}

/// Importing workouts through a fake source: what is stored and sent, what
/// stays on the phone, and how the switch and the anchor behave.
@MainActor
final class WorkoutImporterTests: XCTestCase {
    private var fixture: StoreFixture!
    private var source: FakeWorkoutSource!
    private var importer: WorkoutImporter!
    private var now = Date(timeIntervalSince1970: 100_000)
    /// Envelopes of every request the server has answered, in order.
    private var requests: [[String: Any]] = []

    private var store: EventStore { fixture.store }
    private var trips: TripManager { fixture.trips }
    private var settings: AppSettings { fixture.settings }

    override func setUp() async throws {
        fixture = try StoreFixture()
        settings.produceURLString = "https://example.test/v1/produce"
        source = FakeWorkoutSource()
        let producer = EventProducer(settings: settings, store: store,
                                     network: { NetworkStatus(isOnline: true, isExpensive: false) },
                                     transport: { [unowned self] _, body, _ in try respond(to: body) },
                                     now: { [unowned self] in now })
        importer = WorkoutImporter(settings: settings, trips: trips, store: store, producer: producer,
                                   source: source, defaults: fixture.defaults, now: { [unowned self] in now })
    }

    override func tearDown() async throws {
        importer = nil
        fixture = nil
    }

    private func respond(to body: Data) throws -> (Data, URLResponse) {
        let parts = String(decoding: body, as: UTF8.self).components(separatedBy: "\r\n\r\n")
        let json = try XCTUnwrap(parts.dropFirst().first?.components(separatedBy: "\r\n").first)
        let object = try JSONSerialization.jsonObject(with: Data(json.utf8))
        requests += try (object as? [[String: Any]]) ?? [XCTUnwrap(object as? [String: Any])]
        return (Data("{}".utf8), HTTPURLResponse.stub(202))
    }

    private func workout(startingAgo age: TimeInterval, from device: String? = "Watch7,1") -> WorkoutSample {
        let start = now.addingTimeInterval(-age)
        return WorkoutSample(uuid: UUID(), activity: .run, start: start, end: start.addingTimeInterval(1_500),
                             activeSeconds: 1_440, distanceMeters: 5_230, indoor: false,
                             timeZoneIdentifier: "Asia/Tokyo", sourceProductType: device)
    }

    private func queue(_ samples: [WorkoutSample], anchor: String? = nil) {
        source.batches.append(.success(WorkoutBatch(samples: samples, anchor: anchor.map { Data($0.utf8) })))
    }

    private var workoutEvents: [Event] { fixture.allEvents.filter { $0.type == .workout } }

    // MARK: Switching on

    func testTurningOnAsksForAccessAndReadsFromTheActiveTripsStart() async {
        let tripStart = now.addingTimeInterval(-7_200)
        trips.startTrip(named: "Kyoto", at: tripStart)

        await importer.setEnabled(true)

        XCTAssertTrue(settings.importWorkouts)
        XCTAssertEqual(source.accessRequests, 1)
        XCTAssertEqual(source.reads.map(\.since), [tripStart])
    }

    func testTurningOnOutsideATripReadsFromNow() async {
        await importer.setEnabled(true)
        XCTAssertEqual(source.reads.map(\.since), [now])
    }

    func testTheImportIsOffUntilSwitchedOn() async {
        XCTAssertFalse(settings.importWorkouts)
        trips.startTrip(named: "Kyoto", at: now.addingTimeInterval(-7_200))
        queue([workout(startingAgo: 3_600)])

        await importer.importNew()

        XCTAssertTrue(source.reads.isEmpty, "nothing is read while the switch is off")
        XCTAssertEqual(source.accessRequests, 0)
        XCTAssertTrue(fixture.allEvents.isEmpty)
    }

    func testWithoutHealthDataTheSwitchStaysOff() async {
        source.isAvailable = false
        await importer.setEnabled(true)
        XCTAssertFalse(settings.importWorkouts)
        XCTAssertEqual(source.accessRequests, 0)
        XCTAssertEqual(importer.lastSummary, "Health data is not available on this device")
    }

    func testWithoutTheEntitlementTheSwitchTurnsItselfOff() async {
        source.accessError = WorkoutSourceError.accessUnavailable("Missing com.apple.developer.healthkit entitlement.")
        await importer.setEnabled(true)
        XCTAssertFalse(settings.importWorkouts)
        XCTAssertTrue(source.reads.isEmpty)
        XCTAssertEqual(importer.lastSummary,
                       "Health access is unavailable. Missing com.apple.developer.healthkit entitlement.")
    }

    func testAReadRefusedForGoodTurnsTheSwitchOff() async {
        source.batches = [.failure(WorkoutSourceError.accessUnavailable("Not authorized"))]
        await importer.setEnabled(true)
        XCTAssertFalse(settings.importWorkouts)
        XCTAssertEqual(importer.lastSummary, "Health access is unavailable. Not authorized")
    }

    // MARK: Importing

    func testEachWatchWorkoutInATripBecomesOneWorkoutEvent() async throws {
        let trip = trips.startTrip(named: "Kyoto", at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        queue([run])

        await importer.setEnabled(true)

        let event = try XCTUnwrap(workoutEvents.first)
        XCTAssertEqual(workoutEvents.count, 1)
        XCTAssertEqual(event.id, WorkoutIdentity.eventId(forWorkout: run.uuid))
        XCTAssertEqual(event.tripId, trip.id)
        XCTAssertEqual(event.createdAt, run.start)
        XCTAssertEqual(event.tzOffsetMin, 540)
        XCTAssertEqual(event.text, "Run · 24 min · 5.2 km")
        XCTAssertTrue(settings.attachDeviceContext)
        XCTAssertEqual(event.metadata, WorkoutEnvelope(run).metadata, "no device block, no coordinates")
        XCTAssertEqual(importer.lastSummary, "Added 1 workout")
        XCTAssertEqual(importer.lastImportAt, now)
    }

    func testANewWorkoutIsSentAtOnce() async throws {
        trips.startTrip(named: "Kyoto", at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        queue([run])

        await importer.setEnabled(true)

        XCTAssertEqual(requests.map { $0["type"] as? String }, ["workout"])
        XCTAssertEqual(requests.first?["eventId"] as? String,
                       WorkoutIdentity.eventId(forWorkout: run.uuid).uuidString.lowercased())
        XCTAssertNil((requests.first?["meta"] as? [String: Any])?["device"])
        XCTAssertEqual(workoutEvents.first?.status, .sent)
    }

    func testReadingTheSameWorkoutAgainChangesNothing() async throws {
        trips.startTrip(named: "Kyoto", at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        queue([run])
        await importer.setEnabled(true)
        let sentAt = try XCTUnwrap(workoutEvents.first?.sentAt)

        queue([run])
        now += 60
        await importer.importNew()

        XCTAssertEqual(workoutEvents.count, 1)
        XCTAssertEqual(workoutEvents.first?.status, .sent, "a sent workout stays sent")
        XCTAssertEqual(workoutEvents.first?.sentAt, sentAt)
        XCTAssertEqual(requests.count, 1, "nothing is sent again")
        XCTAssertEqual(importer.lastSummary, "No new workouts · 1 already added")
    }

    func testWorkoutsOutsideATripOrFromAPhoneStayOnThePhone() async {
        trips.startTrip(named: "Kyoto", at: now.addingTimeInterval(-7_200))
        queue([workout(startingAgo: 3_600, from: "iPhone18,1")])
        await importer.setEnabled(true)

        trips.endTrip(at: now)
        now += 3_600
        queue([workout(startingAgo: 1_800)])
        await importer.importNew()

        XCTAssertEqual(source.reads.count, 2)
        XCTAssertTrue(fixture.allEvents.isEmpty)
        XCTAssertTrue(requests.isEmpty)
    }

    func testTheSummaryNamesWhatWasSkipped() async {
        trips.startTrip(named: "Kyoto", at: now.addingTimeInterval(-7_200))
        queue([workout(startingAgo: 3_600, from: "iPhone18,1"), workout(startingAgo: 3_000)])
        await importer.setEnabled(true)
        XCTAssertEqual(importer.lastSummary, "Added 1 workout · 1 not from an Apple Watch")

        trips.endTrip(at: now.addingTimeInterval(-60))
        queue([workout(startingAgo: 30)])
        await importer.importNew()
        XCTAssertEqual(importer.lastSummary, "No new workouts · 1 outside a trip")
    }

    func testAnEmptyReadReportsNoWorkoutsFound() async {
        // A refusal on the Health sheet looks the same: every read is empty.
        trips.startTrip(named: "Kyoto", at: now.addingTimeInterval(-7_200))
        await importer.setEnabled(true)
        XCTAssertTrue(settings.importWorkouts, "the switch stays on")
        XCTAssertTrue(fixture.allEvents.isEmpty)
        XCTAssertEqual(importer.lastSummary, "No workouts found")
    }

    // MARK: The anchor

    func testTheNextReadContinuesFromTheAnchor() async {
        trips.startTrip(named: "Kyoto", at: now.addingTimeInterval(-7_200))
        queue([workout(startingAgo: 3_600)], anchor: "first")
        await importer.setEnabled(true)

        queue([], anchor: "second")
        await importer.importNew()
        await importer.importNew()

        XCTAssertEqual(source.reads.map(\.anchor), [nil, Data("first".utf8), Data("second".utf8)])
    }

    func testAFailedReadKeepsTheAnchorAndSaysWhy() async {
        trips.startTrip(named: "Kyoto", at: now.addingTimeInterval(-7_200))
        queue([], anchor: "first")
        await importer.setEnabled(true)

        source.batches = [.failure(URLError(.timedOut))]
        await importer.importNew()
        XCTAssertTrue(settings.importWorkouts)
        XCTAssertEqual(importer.lastSummary?.hasPrefix("Import failed: "), true)

        source.batches = [.failure(WorkoutSourceError.locked)]
        await importer.importNew()
        XCTAssertTrue(settings.importWorkouts)
        XCTAssertEqual(importer.lastSummary, "Health data is locked until the phone is unlocked")

        await importer.importNew()
        let first = Data("first".utf8)
        XCTAssertEqual(source.reads.map(\.anchor), [nil, first, first, first])
    }

    func testTheAnchorOutlivesTheSwitch() async {
        queue([], anchor: "first")
        await importer.setEnabled(true)
        await importer.setEnabled(false)
        await importer.setEnabled(true)
        XCTAssertEqual(source.reads.last?.anchor, Data("first".utf8),
                       "a workout already read is not read again, deleted from the Outbox or not")
    }

    func testImportsRunOneAtATime() async {
        queue([], anchor: "first")
        await importer.setEnabled(true)
        queue([], anchor: "second")

        async let one: Void = importer.importNew()
        async let two: Void = importer.importNew()
        _ = await (one, two)

        XCTAssertEqual(source.reads.map(\.anchor), [nil, Data("first".utf8), Data("second".utf8)],
                       "the second read starts from where the first ended")
    }
}
