import CoreLocation
import XCTest
@testable import BasicEventProducer

/// Stands in for HealthKit: returns the batches and routes a test sets, and
/// records what the importer asked for.
@MainActor
final class FakeWorkoutSource: WorkoutSource {
    var isAvailable = true
    /// Thrown by the next access request, when set.
    var accessError: Error?
    /// What the next reads return; an empty batch once these run out.
    var batches: [Result<WorkoutBatch, Error>] = []
    /// Routes by workout; a workout missing here has no route yet.
    var routes: [UUID: [CLLocation]] = [:]
    /// Thrown by every route read while set.
    var routeError: Error?
    /// Thrown by the route reads of these workouts only.
    var routeErrors: [UUID: Error] = [:]
    /// Runs in the middle of each workout read, as the owner can act while one runs.
    var duringRead: (@MainActor () async -> Void)?
    /// Runs in the middle of each route read, as the owner can act while one runs.
    var duringRouteRead: (@MainActor () async -> Void)?
    /// Whether each access request included routes.
    private(set) var accessRequests: [Bool] = []
    private(set) var reads: [(since: Date, anchor: Data?)] = []
    private(set) var routeReads: [UUID] = []

    func requestAccess(includingRoutes: Bool) async throws {
        accessRequests.append(includingRoutes)
        if let accessError { throw accessError }
    }

    func workouts(since: Date, anchor: Data?) async throws -> WorkoutBatch {
        reads.append((since, anchor))
        // Lets other work run, as a real read does.
        await Task.yield()
        await duringRead?()
        guard !batches.isEmpty else { return WorkoutBatch(samples: [], anchor: nil) }
        return try batches.removeFirst().get()
    }

    func route(ofWorkout workout: UUID) async throws -> [CLLocation]? {
        routeReads.append(workout)
        await Task.yield()
        await duringRouteRead?()
        if let error = routeError ?? routeErrors[workout] { throw error }
        return routes[workout]
    }

    private var onChange: (@MainActor @Sendable () async -> Void)?
    var isObserving: Bool { onChange != nil }

    func observe(_ onChange: @escaping @MainActor @Sendable () async -> Void) {
        self.onChange = onChange
    }

    func stopObserving() {
        onChange = nil
    }

    /// What HealthKit does when a workout is saved: calls the observer and
    /// waits for it to finish.
    func workoutSaved() async {
        await onChange?()
    }
}

/// A route read that fails for that route alone.
private struct RouteReadFailure: LocalizedError {
    var errorDescription: String? { "The route could not be read" }
}

/// Importing workouts through a fake source: what is stored and sent, what
/// stays on the phone, and how the switch and the anchor behave.
@MainActor
final class WorkoutImporterTests: XCTestCase {
    private var fixture: StoreFixture!
    private var source: FakeWorkoutSource!
    private var zones: PrivacyZoneStore!
    private var importer: WorkoutImporter!
    private var producer: EventProducer!
    private var now = Date(timeIntervalSince1970: 100_000)
    /// Envelopes of every request the server has answered, in order.
    private var requests: [[String: Any]] = []
    /// While true the server takes a request, and its answer is lost on the way back.
    private var losesAnswers = false
    /// While true no request reaches the server.
    private var isOffline = false
    /// Answers questions about events: the server has each one as it was sent.
    private var website: FakeEventServer!
    private var eventState: EventStateService!
    /// The events the owner has deleted on the website.
    private var deletedOnWebsite: Set<UUID> = []
    /// While false the server holds its answers, as on a slow network, until `releaseAnswers()`.
    private var serverAnswers = true
    private var heldAnswers: [CheckedContinuation<Void, Never>] = []
    /// Sends the producer asked background time for, finished before the store goes away.
    private var backgroundWork: [(name: String, work: Task<Void, Never>)] = []
    /// The zone list the server returns. Nil while it cannot be reached, so no zone is ever confirmed.
    private var serverZones: String?
    /// While true a privacy zone may be missing on the phone.
    private var zonesAreMissing = false

    private var store: EventStore { fixture.store }
    private var trips: TripManager { fixture.trips }
    private var settings: AppSettings { fixture.settings }

    override func setUp() async throws {
        fixture = try StoreFixture()
        settings.produceURLString = "https://example.test/v1/produce"
        source = FakeWorkoutSource()
        producer = EventProducer(settings: settings, store: store,
                                 network: { NetworkStatus(isOnline: true, isExpensive: false) },
                                 transport: { [unowned self] _, body, _ in try await answer(body) },
                                 now: { [unowned self] in now })
        producer.keepAwake = { [unowned self] in backgroundWork.append(($0, $1)) }
        website = FakeEventServer()
        website.otherwise = { [unowned self] in try serverState(of: $0) }
        makeImporter()
    }

    /// The importer with the zones stored on the phone, as a launch makes them.
    private func makeImporter() {
        zones = PrivacyZoneStore(settings: settings, defaults: fixture.defaults, transport: { [unowned self] _ in
            guard let serverZones else { throw URLError(.notConnectedToInternet) }
            return (Data(serverZones.utf8), HTTPURLResponse.stub(200))
        })
        let tripState = TripStateService(trips: trips, store: store, client: FakeTripServer(),
                                         tracking: FakeTripTracking(), producer: producer, defaults: fixture.defaults)
        eventState = EventStateService(store: store, client: website, tripState: tripState)
        importer = WorkoutImporter(settings: settings, trips: trips, store: store, producer: producer,
                                   source: source, filter: { [unowned self] in filter }, eventState: eventState,
                                   defaults: fixture.defaults, now: { [unowned self] in now })
    }

    private var filter: ZoneFilter {
        zonesAreMissing ? ZoneFilter(zones: zones.zones, unconfirmed: [], isComplete: false) : zones.filter
    }

    override func tearDown() async throws {
        releaseAnswers()
        for task in backgroundWork { await task.work.value }
        importer = nil
        eventState = nil
        producer = nil
        zones = nil
        fixture = nil
    }

    private func answer(_ body: Data) async throws -> (Data, URLResponse) {
        if !serverAnswers { await withCheckedContinuation { heldAnswers.append($0) } }
        return try respond(to: body)
    }

    private func releaseAnswers() {
        serverAnswers = true
        for held in heldAnswers { held.resume() }
        heldAnswers = []
    }

    private func respond(to body: Data) throws -> (Data, URLResponse) {
        if isOffline { throw URLError(.notConnectedToInternet) }
        let parts = String(decoding: body, as: UTF8.self).components(separatedBy: "\r\n\r\n")
        let json = try XCTUnwrap(parts.dropFirst().first?.components(separatedBy: "\r\n").first)
        let object = try JSONSerialization.jsonObject(with: Data(json.utf8))
        requests += try (object as? [[String: Any]]) ?? [XCTUnwrap(object as? [String: Any])]
        if losesAnswers { throw URLError(.networkConnectionLost) }
        return (Data("{}".utf8), HTTPURLResponse.stub(202))
    }

    /// What `GET /v1/events/{eventId}` says about an event.
    private func serverState(of id: UUID) throws -> EventServerState {
        if isOffline { throw URLError(.notConnectedToInternet) }
        let wireID = id.uuidString.lowercased()
        guard let sent = requests.first(where: { $0["eventId"] as? String == wireID }) else { return .unknown }
        let createdAt = try XCTUnwrap(Formatters.iso8601.date(from: XCTUnwrap(sent["createdAt"] as? String)))
        let isDeleted = deletedOnWebsite.contains(id)
        return .found(OwnerEvent(eventId: wireID, text: isDeleted ? nil : sent["text"] as? String, createdAt: createdAt,
                                 place: .nowhere, deleted: isDeleted))
    }

    private func workout(startingAgo age: TimeInterval, lasting duration: TimeInterval = 1_500,
                         from device: String? = "Watch7,1", indoor: Bool? = false) -> WorkoutSample {
        let start = now.addingTimeInterval(-age)
        return WorkoutSample(uuid: UUID(), activity: .run, start: start, end: start.addingTimeInterval(duration),
                             activeSeconds: min(duration, 1_440), distanceMeters: 5_230, indoor: indoor,
                             timeZoneIdentifier: "Asia/Tokyo", sourceProductType: device)
    }

    /// A route heading north from the start of `sample`: points 10 s and
    /// 100 m apart.
    private func route(of sample: WorkoutSample, points count: Int = 5) -> [CLLocation] {
        (0..<count).map { index in
            CLLocation(coordinate: CLLocationCoordinate2D(latitude: 34.9858 + Double(index) * 100 / 111_195,
                                                          longitude: 135.7588),
                       altitude: 30, horizontalAccuracy: 5, verticalAccuracy: 4, course: 0, speed: 3,
                       timestamp: sample.start.addingTimeInterval(Double(index) * 10))
        }
    }

    /// The fixes stored from the route of `sample`.
    private func routeFixes(of sample: WorkoutSample) -> [Event] {
        let session = WorkoutIdentity.routeSessionId(forWorkout: sample.uuid)
        return fixture.allEvents.filter { $0.type == .locationStream && $0.streamSessionId == session }
    }

    /// Turns on the import of workouts, which reads `samples`, then of routes.
    private func importWithRoutes(_ samples: [WorkoutSample]) async {
        queue(samples)
        await importer.setEnabled(true)
        await importer.setRoutesEnabled(true)
    }

    /// Waits until `condition` holds, for five seconds at most. The work it
    /// waits for can leave the main actor, so this counts time, unlike `waitUntil`.
    private func wait(_ condition: () -> Bool) async {
        let end = Date() + 5
        while !condition(), Date() < end { try? await Task.sleep(for: .milliseconds(10)) }
    }

    private func queue(_ samples: [WorkoutSample], anchor: String? = nil) {
        source.batches.append(.success(WorkoutBatch(samples: samples, anchor: anchor.map { Data($0.utf8) })))
    }

    private var workoutEvents: [Event] { fixture.allEvents.filter { $0.type == .workout } }

    /// An import whose read finds Health out of reach, which turns the switches off.
    private func loseHealthAccess() async {
        source.batches = [.failure(WorkoutSourceError.accessUnavailable("Not authorized"))]
        await importer.importNew()
        XCTAssertFalse(settings.importWorkouts)
    }

    // MARK: Switching on

    func testTurningOnAsksForAccessAndReadsFromTheActiveTripsStart() async {
        let tripStart = now.addingTimeInterval(-7_200)
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: tripStart)

        await importer.setEnabled(true)

        XCTAssertTrue(settings.importWorkouts)
        XCTAssertEqual(source.accessRequests, [false])
        XCTAssertEqual(source.reads.map(\.since), [tripStart])
    }

    func testTurningOnOutsideATripReadsFromNow() async {
        await importer.setEnabled(true)
        XCTAssertEqual(source.reads.map(\.since), [now])
    }

    func testWorkoutsRecordedWhileTheImportWasOffDuringATripStayOnThePhone() async {
        let tripStart = now.addingTimeInterval(-7_200)
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: tripStart)
        await importer.setEnabled(true)
        await importer.setEnabled(false)
        now += 3_600
        let whileOff = workout(startingAgo: 1_800)
        now += 3_600

        queue([whileOff])
        await importer.setEnabled(true)

        XCTAssertEqual(source.reads.last?.since, tripStart, "the import keeps its start")
        XCTAssertTrue(workoutEvents.isEmpty)
        XCTAssertEqual(importer.lastSummary, "No new workouts · 1 recorded while the import was off")
    }

    func testAWorkoutRecordedBeforeTheImportWentOffIsAddedWhenTheWatchSyncsItLater() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        await importer.setEnabled(true)
        now += 3_000
        // Recorded while the import was on, and not yet on the phone.
        let run = workout(startingAgo: 2_700)
        await importer.importNew()
        await importer.setEnabled(false)
        now += 60
        await importer.setEnabled(true)

        now += 300
        queue([run])
        await importer.importNew()

        XCTAssertEqual(workoutEvents.map(\.id), [WorkoutIdentity.eventId(forWorkout: run.uuid)])
    }

    func testEachStretchTheImportWasOffDuringATripIsLeftOut() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        await importer.setEnabled(true)
        now += 600
        await importer.setEnabled(false)
        now += 600
        let firstOff = workout(startingAgo: 300, lasting: 240)
        await importer.setEnabled(true)
        now += 600
        let between = workout(startingAgo: 300, lasting: 240)
        await importer.setEnabled(false)
        now += 600
        let secondOff = workout(startingAgo: 300, lasting: 240)
        await importer.setEnabled(true)

        // The watch syncs all three at once.
        queue([firstOff, between, secondOff])
        await importer.importNew()

        XCTAssertEqual(workoutEvents.map(\.id), [WorkoutIdentity.eventId(forWorkout: between.uuid)])
        XCTAssertEqual(importer.lastSummary, "Added 1 workout · 2 recorded while the import was off")
    }

    func testAWorkoutInProgressWhenTheImportWentOffStaysOnThePhoneWithItsRoute() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        await importer.setEnabled(true)
        await importer.setRoutesEnabled(true)
        // A 45-minute run, with the import off from its 20th to its 30th minute.
        let run = workout(startingAgo: 1_200, lasting: 2_700)
        source.routes[run.uuid] = route(of: run)
        await importer.setEnabled(false)
        now += 600
        await importer.setEnabled(true)

        now += 900
        queue([run])
        await importer.importNew()

        XCTAssertTrue(settings.importWorkoutRoutes)
        XCTAssertTrue(fixture.allEvents.isEmpty)
        XCTAssertTrue(source.routeReads.isEmpty)
        XCTAssertEqual(importer.lastSummary, "No new workouts · 1 recorded while the import was off")
    }

    func testLosingHealthAccessAfterTheOwnerTurnedTheImportOffLeavesOutBothStretches() async {
        let tripStart = now.addingTimeInterval(-7_200)
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: tripStart)
        await importer.setEnabled(true)
        now += 600
        await importer.setEnabled(false)
        now += 600
        let ownerOff = workout(startingAgo: 300, lasting: 240)
        await importer.setEnabled(true)
        now += 600
        let between = workout(startingAgo: 300, lasting: 240)
        await loseHealthAccess()
        now += 600
        let accessLost = workout(startingAgo: 300, lasting: 240)
        await importer.setEnabled(true)

        queue([ownerOff, between, accessLost])
        await importer.importNew()

        XCTAssertEqual(source.reads.last?.since, tripStart)
        XCTAssertEqual(workoutEvents.map(\.id), [WorkoutIdentity.eventId(forWorkout: between.uuid)])
        XCTAssertEqual(importer.lastSummary, "Added 1 workout · 2 recorded while the import was off")
    }

    func testTurningTheImportOffAfterHealthAccessWasLostLeavesOutBothStretches() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        await importer.setEnabled(true)
        now += 600
        await loseHealthAccess()
        now += 600
        let accessLost = workout(startingAgo: 300, lasting: 240)
        await importer.setEnabled(true)
        now += 600
        let between = workout(startingAgo: 300, lasting: 240)
        await importer.setEnabled(false)
        now += 600
        let ownerOff = workout(startingAgo: 300, lasting: 240)
        await importer.setEnabled(true)

        queue([accessLost, between, ownerOff])
        await importer.importNew()

        XCTAssertEqual(workoutEvents.map(\.id), [WorkoutIdentity.eventId(forWorkout: between.uuid)])
        XCTAssertEqual(importer.lastSummary, "Added 1 workout · 2 recorded while the import was off")
    }

    func testAFailedAttemptToTurnTheImportBackOnKeepsWhenItWentOff() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        await importer.setEnabled(true)
        await importer.setEnabled(false)
        now += 600
        let whileOff = workout(startingAgo: 300, lasting: 240)
        source.accessError = WorkoutSourceError.accessUnavailable("Not authorized")
        await importer.setEnabled(true)
        XCTAssertFalse(settings.importWorkouts)

        now += 600
        source.accessError = nil
        await importer.setEnabled(true)
        queue([whileOff])
        await importer.importNew()

        XCTAssertTrue(workoutEvents.isEmpty)
        XCTAssertEqual(importer.lastSummary, "No new workouts · 1 recorded while the import was off")
    }

    func testTurningTheImportBackOnInALaterTripReadsFromThatTripsStart() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        await importer.setEnabled(true)
        await importer.setEnabled(false)
        trips.endTrip(at: now)
        now += 86_400
        let osaka = trips.startTrip(named: "Osaka", publishWhileLive: true, at: now.addingTimeInterval(-3_600))

        await importer.setEnabled(true)

        XCTAssertEqual(source.reads.last?.since, osaka.startedAt)
    }

    func testTheImportIsOffUntilSwitchedOn() async {
        XCTAssertFalse(settings.importWorkouts)
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        queue([workout(startingAgo: 3_600)])

        await importer.importNew()

        XCTAssertTrue(source.reads.isEmpty, "nothing is read while the switch is off")
        XCTAssertEqual(source.accessRequests, [])
        XCTAssertTrue(fixture.allEvents.isEmpty)
    }

    func testWithoutHealthDataTheSwitchStaysOff() async {
        source.isAvailable = false
        await importer.setEnabled(true)
        XCTAssertFalse(settings.importWorkouts)
        XCTAssertEqual(source.accessRequests, [])
        XCTAssertEqual(importer.lastSummary, "Health data is not available on this device")
    }

    func testWithoutTheEntitlementTheSwitchTurnsItselfOff() async {
        settings.importWorkoutRoutes = true
        source.accessError = WorkoutSourceError.accessUnavailable("Missing com.apple.developer.healthkit entitlement.")
        await importer.setEnabled(true)
        XCTAssertFalse(settings.importWorkouts)
        XCTAssertFalse(settings.importWorkoutRoutes)
        XCTAssertEqual(source.accessRequests, [true], "the routes were asked for with the workouts")
        XCTAssertTrue(source.reads.isEmpty)
        XCTAssertEqual(importer.lastSummary,
                       "Health access is unavailable. Missing com.apple.developer.healthkit entitlement.")
    }

    func testTheSwitchesAreFreeOnceHealthHasAnswered() async {
        var requestingDuringReads: [Bool] = []
        source.duringRead = { [unowned self] in requestingDuringReads.append(importer.isRequestingAccess) }
        await importer.setEnabled(true)
        await importer.setRoutesEnabled(true)
        XCTAssertEqual(requestingDuringReads, [false, false], "the imports after the Health sheet leave the switches free")
    }

    func testAnImportTurnedOffDuringItsReadStoresNothing() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        queue([workout(startingAgo: 3_600)], anchor: "first")
        source.duringRead = { [unowned self] in await importer.setEnabled(false) }
        await importer.setEnabled(true)

        XCTAssertFalse(settings.importWorkouts)
        XCTAssertTrue(fixture.allEvents.isEmpty)
        XCTAssertTrue(requests.isEmpty)

        source.duringRead = nil
        await importer.setEnabled(true)
        XCTAssertEqual(source.reads.map(\.anchor), [nil, nil], "the anchor of the read cut short is not kept")
    }

    func testAReadRefusedForGoodTurnsTheSwitchOff() async {
        source.batches = [.failure(WorkoutSourceError.accessUnavailable("Not authorized"))]
        await importer.setEnabled(true)
        XCTAssertFalse(settings.importWorkouts)
        XCTAssertEqual(importer.lastSummary, "Health access is unavailable. Not authorized")
    }

    // MARK: Importing

    func testEachWatchWorkoutInATripBecomesOneWorkoutEvent() async throws {
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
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
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        queue([run])

        await importer.setEnabled(true)

        XCTAssertEqual(requests.map { $0["type"] as? String }, ["workout"])
        XCTAssertEqual(requests.first?["eventId"] as? String,
                       WorkoutIdentity.eventId(forWorkout: run.uuid).uuidString.lowercased())
        XCTAssertNil((requests.first?["meta"] as? [String: Any])?["device"])
        XCTAssertEqual(workoutEvents.first?.status, .sent)
    }

    func testAWorkoutAndItsRouteWaitWhileAutoSendIsOff() async {
        settings.autoSend = false
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        source.routes[run.uuid] = route(of: run)

        await importWithRoutes([run])

        XCTAssertEqual(workoutEvents.map(\.status), [.pending])
        XCTAssertEqual(routeFixes(of: run).map(\.status), Array(repeating: .pending, count: 5))
        XCTAssertTrue(requests.isEmpty)
    }

    func testReadingTheSameWorkoutAgainChangesNothing() async throws {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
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

    // MARK: Edited workouts

    /// A new text, time and place for a workout, as its owner can set them on
    /// the phone and on the website.
    private func edit(of sample: WorkoutSample) -> EventChanges {
        EventChanges(text: "Up to the temple", createdAt: sample.start.addingTimeInterval(600),
                     place: .at(latitude: 34.9948, longitude: 135.785))
    }

    private func assertShows(_ edit: EventChanges, _ when: String, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertEqual(workoutEvents.map(\.text), [edit.text], when, file: file, line: line)
        XCTAssertEqual(workoutEvents.map(\.createdAt), [edit.createdAt], when, file: file, line: line)
        XCTAssertEqual(workoutEvents.map(\.place), [edit.place], when, file: file, line: line)
        XCTAssertEqual(workoutEvents.map { $0.metadata["activityType"] }, ["run"], when, file: file, line: line)
    }

    func testAnEditMadeOnTheWebsiteShowsAndHealthDoesNotUndoIt() async throws {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        queue([run])
        await importer.setEnabled(true)
        let event = try XCTUnwrap(workoutEvents.first)

        let edit = edit(of: run)
        store.serverAnswered(OwnerEvent(eventId: event.wireID, text: edit.text, createdAt: try XCTUnwrap(edit.createdAt),
                                        place: edit.place, deleted: false), about: event)
        assertShows(edit, "once the server has answered")

        queue([run])
        await importer.importNew()
        assertShows(edit, "after the workout was read again")
        XCTAssertEqual(importer.lastSummary, "No new workouts · 1 already added")
        XCTAssertEqual(requests.count, 1, "nothing is sent again")
    }

    func testHealthDoesNotUndoAnEditMadeOnThePhone() async throws {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        queue([run])
        await importer.setEnabled(true)
        let event = try XCTUnwrap(workoutEvents.first)

        let edit = edit(of: run)
        let queued = try XCTUnwrap(store.revise(event, edit, zones: zones.filter))
        queue([run])
        await importer.importNew()
        assertShows(edit, "while the edit waits")

        await producer.send(queued)
        queue([run])
        await importer.importNew()
        assertShows(edit, "once the server has the edit")
        XCTAssertEqual(requests.map { $0["type"] as? String }, ["workout", "event_edit"])
    }

    /// The route is what the watch recorded, whatever time the owner gives
    /// the workout meanwhile.
    func testTheRouteOfAMovedWorkoutKeepsTheTimesItWasRecordedAt() async throws {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        await importWithRoutes([run])
        let event = try XCTUnwrap(workoutEvents.first)
        _ = try XCTUnwrap(store.revise(event, edit(of: run), zones: zones.filter))

        source.routes[run.uuid] = route(of: run)
        await importer.importNew()
        XCTAssertEqual(routeFixes(of: run).map(\.createdAt).sorted(), route(of: run).map(\.timestamp))
        XCTAssertEqual(importer.lastSummary, "Added 5 route points")
    }

    // MARK: Workouts left out

    func testWorkoutsOutsideATripOrFromAPhoneStayOnThePhone() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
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
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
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
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        await importer.setEnabled(true)
        XCTAssertTrue(settings.importWorkouts, "the switch stays on")
        XCTAssertTrue(fixture.allEvents.isEmpty)
        XCTAssertEqual(importer.lastSummary, "No workouts found")
    }

    // MARK: The anchor

    func testTheNextReadContinuesFromTheAnchor() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        queue([workout(startingAgo: 3_600)], anchor: "first")
        await importer.setEnabled(true)

        queue([], anchor: "second")
        await importer.importNew()
        await importer.importNew()

        XCTAssertEqual(source.reads.map(\.anchor), [nil, Data("first".utf8), Data("second".utf8)])
    }

    func testAFailedReadKeepsTheAnchorAndSaysWhy() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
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

    // MARK: Background delivery

    func testAWorkoutSavedToHealthIsImportedWithoutOpeningTheApp() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        await importer.setEnabled(true)
        XCTAssertTrue(source.isObserving)

        let run = workout(startingAgo: 1_800)
        queue([run])
        await source.workoutSaved()
        for task in backgroundWork { await task.work.value }

        XCTAssertEqual(workoutEvents.map(\.id), [WorkoutIdentity.eventId(forWorkout: run.uuid)])
        XCTAssertEqual(requests.map { $0["type"] as? String }, ["workout"])
    }

    func testHealthHearsBackOnceTheWorkoutIsStoredAndTheSendGoesOnWithBackgroundTime() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        await importer.setEnabled(true)
        XCTAssertTrue(backgroundWork.isEmpty)

        serverAnswers = false
        // Answers come within a few seconds at the latest.
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(5))
            self?.releaseAnswers()
        }
        let run = workout(startingAgo: 1_800)
        queue([run])
        await source.workoutSaved()

        XCTAssertEqual(workoutEvents.map(\.id), [WorkoutIdentity.eventId(forWorkout: run.uuid)])
        XCTAssertNotEqual(workoutEvents.first?.status, .sent, "Health hears back before the server answers")
        XCTAssertEqual(backgroundWork.map(\.name), ["Workout import"])

        releaseAnswers()
        for task in backgroundWork { await task.work.value }
        XCTAssertEqual(requests.map { $0["type"] as? String }, ["workout"])
        XCTAssertEqual(workoutEvents.first?.status, .sent)
    }

    func testHealthHearsBackBeforeTheRoutesAreRead() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        await importWithRoutes([])
        let run = workout(startingAgo: 1_800)
        queue([run])
        source.routes[run.uuid] = route(of: run)
        var hasHeardBack = false, hadHeardBack: Bool?
        source.duringRouteRead = {
            let end = Date() + 5
            while !hasHeardBack, Date() < end { try? await Task.sleep(for: .milliseconds(20)) }
            hadHeardBack = hasHeardBack
        }

        await source.workoutSaved()
        hasHeardBack = true
        XCTAssertEqual(workoutEvents.map(\.id), [WorkoutIdentity.eventId(forWorkout: run.uuid)])
        XCTAssertTrue(importer.isImporting, "the route is still to be read")

        for task in backgroundWork { await task.work.value }
        XCTAssertEqual(hadHeardBack, true)
        XCTAssertEqual(routeFixes(of: run).map(\.status), Array(repeating: .sent, count: 5))
        XCTAssertFalse(importer.isImporting)
    }

    func testHealthHearsBackBeforeTheServerIsAskedAboutAWaitingRoute() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        await importWithRoutes([workout(startingAgo: 3_600)])
        var hasHeardBack = false, hadHeardBack: Bool?
        website.beforeAnswer = {
            let end = Date() + 5
            while !hasHeardBack, Date() < end { try? await Task.sleep(for: .milliseconds(20)) }
            hadHeardBack = hasHeardBack
        }

        await source.workoutSaved()
        hasHeardBack = true
        for task in backgroundWork { await task.work.value }
        XCTAssertEqual(hadHeardBack, true)
    }

    func testHealthHearsBackWhileAnEarlierImportWaitsForTheServer() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600), walk = workout(startingAgo: 1_800)
        await importWithRoutes([run])
        source.routes = [run.uuid: route(of: run), walk.uuid: route(of: walk)]
        var hasHeardBack = false, hadHeardBack: Bool?, isServerAsked = false
        website.beforeAnswer = { [unowned self] in
            isServerAsked = true
            await wait { hasHeardBack }
            hadHeardBack = hasHeardBack
        }
        // The later import's route takes until the earlier import has ended.
        var hasEnded = false
        source.duringRouteRead = { [unowned self] in
            if source.routeReads.last == walk.uuid { await wait { hasEnded } }
        }
        async let earlier: Void = importer.importNew()
        await wait { isServerAsked }

        queue([walk])
        await source.workoutSaved()
        hasHeardBack = true
        XCTAssertEqual(Set(workoutEvents.map(\.id)),
                       Set([run, walk].map { WorkoutIdentity.eventId(forWorkout: $0.uuid) }))
        XCTAssertTrue(routeFixes(of: run).isEmpty)

        await earlier
        XCTAssertEqual(hadHeardBack, true)
        XCTAssertTrue(importer.isImporting, "the later import still has a route to read")
        hasEnded = true
        for task in backgroundWork { await task.work.value }
        XCTAssertEqual([run, walk].map { routeFixes(of: $0).count }, [5, 5])
        XCTAssertFalse(importer.isImporting)
    }

    func testTheReasonOfAFailedReadOutlastsTheEndOfAnEarlierImport() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        await importWithRoutes([workout(startingAgo: 3_600)])
        var hasFailed = false, isServerAsked = false
        website.beforeAnswer = { [unowned self] in
            isServerAsked = true
            await wait { hasFailed }
        }
        async let earlier: Void = importer.importNew()
        await wait { isServerAsked }

        source.batches = [.failure(WorkoutSourceError.accessUnavailable("Not authorized"))]
        await source.workoutSaved()
        hasFailed = true
        await earlier
        for task in backgroundWork { await task.work.value }

        XCTAssertFalse(settings.importWorkouts)
        XCTAssertEqual(importer.lastSummary, "Health access is unavailable. Not authorized")
        XCTAssertFalse(importer.isImporting)
    }

    func testObservingRunsWhileTheSwitchIsOn() async {
        importer.startObserving()
        XCTAssertFalse(source.isObserving, "not at a launch with the switch off")

        await importer.setEnabled(true)
        XCTAssertTrue(source.isObserving)
        await importer.setEnabled(false)
        XCTAssertFalse(source.isObserving)

        settings.importWorkouts = true
        importer.startObserving()
        XCTAssertTrue(source.isObserving, "at a launch with the switch on")
    }

    func testLosingAccessToHealthStopsObserving() async {
        await importer.setEnabled(true)
        source.batches = [.failure(WorkoutSourceError.accessUnavailable("Not authorized"))]
        await source.workoutSaved()
        XCTAssertFalse(settings.importWorkouts)
        XCTAssertFalse(source.isObserving)
    }

    // MARK: Routes

    func testTurningRoutesOnAsksForAccessToThem() async {
        await importer.setEnabled(true)
        XCTAssertFalse(settings.importWorkoutRoutes, "off until switched on")

        await importer.setRoutesEnabled(true)
        XCTAssertTrue(settings.importWorkoutRoutes)

        await importer.setEnabled(false)
        await importer.setEnabled(true)
        XCTAssertEqual(source.accessRequests, [false, true, true])
    }

    func testBothSwitchesStayOnAtTheNextLaunch() async {
        await importer.setEnabled(true)
        await importer.setRoutesEnabled(true)
        let next = AppSettings(defaults: fixture.defaults)
        XCTAssertTrue(next.importWorkouts)
        XCTAssertTrue(next.importWorkoutRoutes)
    }

    func testRoutesNeedTheWorkoutImportOn() async {
        await importer.setRoutesEnabled(true)
        XCTAssertFalse(settings.importWorkoutRoutes)
        XCTAssertEqual(source.accessRequests, [])
    }

    func testARoutesPointsBecomeFixesOfTheWorkoutsTrip() async throws {
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        source.routes[run.uuid] = route(of: run)

        await importWithRoutes([run])

        let fixes = routeFixes(of: run)
        XCTAssertEqual(Set(fixes.map(\.id)),
                       Set(route(of: run).map { WorkoutIdentity.fixId(forWorkout: run.uuid, at: $0.timestamp) }))
        for fix in fixes {
            XCTAssertEqual(fix.tripId, trip.id)
            XCTAssertEqual(fix.tzOffsetMin, 540)
            XCTAssertNil(fix.metadata["device"])
            XCTAssertEqual(fix.metadata["source"], .string("apple_watch"))
            XCTAssertEqual(fix.status, .sent)
        }
        XCTAssertEqual(requests.filter { $0["type"] as? String == "location_stream" }.count, 5)
        XCTAssertEqual(importer.lastSummary, "Added 5 route points")
        XCTAssertEqual(source.routeReads, [run.uuid], "read once")
    }

    func testAWorkoutReadAfterItsTripEndedJoinsThatTripWithItsRoute() async {
        let kyoto = trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        await importer.setEnabled(true)
        await importer.setRoutesEnabled(true)
        let run = workout(startingAgo: 3_600)
        source.routes[run.uuid] = route(of: run)
        trips.endTrip(at: now.addingTimeInterval(-600))
        let osaka = trips.startTrip(named: "Osaka", publishWhileLive: true, at: now.addingTimeInterval(-300))

        queue([run])
        await importer.importNew()

        XCTAssertNotEqual(kyoto.id, osaka.id)
        XCTAssertEqual(workoutEvents.map(\.tripId), [kyoto.id], "the trip it was recorded in")
        XCTAssertEqual(routeFixes(of: run).count, 5)
        XCTAssertEqual(Set(routeFixes(of: run).map(\.tripId)), [kyoto.id])
    }

    func testARouteNotSavedYetIsReadOnALaterImport() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        await importWithRoutes([run])
        XCTAssertTrue(routeFixes(of: run).isEmpty)
        XCTAssertEqual(importer.lastSummary, "No new workouts · 1 route still to come")

        source.routes[run.uuid] = route(of: run)
        now += 600
        await importer.importNew()
        XCTAssertEqual(routeFixes(of: run).count, 5)

        await importer.importNew()
        XCTAssertEqual(source.routeReads, [run.uuid, run.uuid], "read until it arrives, and no more")
    }

    func testARouteSavedWhileNoImportRanIsReadAfter24Hours() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        await importWithRoutes([run])

        now += WorkoutRouteBacklog.patience + 1
        source.routes[run.uuid] = route(of: run)
        await importer.importNew()

        XCTAssertEqual(routeFixes(of: run).count, 5, "the first import after 24 hours reads it once more")
    }

    func testARouteIsGivenUpAfter24Hours() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        await importWithRoutes([run])

        now += WorkoutRouteBacklog.patience + 1
        await importer.importNew()
        XCTAssertEqual(importer.lastSummary, "No workouts found", "no route still to come")

        source.routes[run.uuid] = route(of: run)
        await importer.importNew()
        XCTAssertTrue(routeFixes(of: run).isEmpty)
        XCTAssertEqual(source.routeReads, [run.uuid, run.uuid])
    }

    func testAnImportThatFindsHealthLockedAfter24HoursGivesNoRouteUp() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let first = workout(startingAgo: 3_600), second = workout(startingAgo: 3_000)
        await importWithRoutes([first, second])

        now += WorkoutRouteBacklog.patience + 1
        source.routeError = WorkoutSourceError.locked
        await importer.importNew()
        XCTAssertEqual(source.routeReads, [first.uuid, second.uuid, first.uuid], "the reads end at the failure")

        source.routeError = nil
        source.routes[first.uuid] = route(of: first)
        source.routes[second.uuid] = route(of: second)
        await importer.importNew()
        XCTAssertEqual(routeFixes(of: first).count, 5, "the route whose read failed")
        XCTAssertEqual(routeFixes(of: second).count, 5, "the route the failed import did not reach")
    }

    func testAnImportThatFindsHealthLockedPartWayGivesUpOnlyWhatItLookedFor() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let first = workout(startingAgo: 3_600), second = workout(startingAgo: 3_000)
        await importWithRoutes([first, second])

        now += WorkoutRouteBacklog.patience + 1
        source.routeErrors[second.uuid] = WorkoutSourceError.locked
        await importer.importNew()

        source.routeErrors = [:]
        source.routes[first.uuid] = route(of: first)
        source.routes[second.uuid] = route(of: second)
        await importer.importNew()
        XCTAssertTrue(routeFixes(of: first).isEmpty, "looked for once more after 24 hours")
        XCTAssertEqual(routeFixes(of: second).count, 5)
    }

    func testARouteWhoseReadFailsLeavesTheNextRouteToBeRead() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let first = workout(startingAgo: 3_600), second = workout(startingAgo: 3_000)
        source.routes[first.uuid] = route(of: first)
        source.routes[second.uuid] = route(of: second)
        source.routeErrors[first.uuid] = RouteReadFailure()

        await importWithRoutes([first, second])

        XCTAssertTrue(routeFixes(of: first).isEmpty)
        XCTAssertEqual(routeFixes(of: second).count, 5)
        XCTAssertEqual(importer.lastSummary,
                       "Added 5 route points · 1 route still to come · Route not read: The route could not be read")

        source.routeErrors = [:]
        await importer.importNew()
        XCTAssertEqual(routeFixes(of: first).count, 5, "read by the next import")
    }

    func testARouteWhoseReadFailsEachTimeIsGivenUpAfter24Hours() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        source.routeErrors[run.uuid] = RouteReadFailure()
        await importWithRoutes([run])

        now += WorkoutRouteBacklog.patience + 1
        await importer.importNew()
        XCTAssertEqual(importer.lastSummary, "No new workouts · Route not read: The route could not be read",
                       "read once more, then given up")

        await importer.importNew()
        XCTAssertEqual(source.routeReads, [run.uuid, run.uuid])
        XCTAssertEqual(importer.lastSummary, "No workouts found")
    }

    func testTheWorkoutsAddedWhenTheImportIsTurnedOnWaitForTheRoutesSwitch() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        source.routes[run.uuid] = route(of: run)
        queue([run])
        await importer.setEnabled(true)
        XCTAssertTrue(source.routeReads.isEmpty, "routes are off")

        now += 3_600
        await importer.setRoutesEnabled(true)
        XCTAssertEqual(routeFixes(of: run).count, 5, "the routes switch shows only once the import is on")
    }

    func testAWorkoutAddedWhileRoutesAreOffKeepsItsRouteOnThePhone() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        await importer.setEnabled(true)
        let run = workout(startingAgo: 1_800)
        source.routes[run.uuid] = route(of: run)
        queue([run])
        await importer.importNew()

        now += 3_600
        await importer.setRoutesEnabled(true)

        XCTAssertEqual(workoutEvents.count, 1)
        XCTAssertTrue(source.routeReads.isEmpty)
        XCTAssertTrue(routeFixes(of: run).isEmpty)
    }

    func testTurningRoutesOffDropsTheRoutesStillToCome() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        await importWithRoutes([run])
        XCTAssertEqual(importer.lastSummary, "No new workouts · 1 route still to come")

        await importer.setRoutesEnabled(false)
        source.routes[run.uuid] = route(of: run)
        now += 600
        await importer.setRoutesEnabled(true)

        XCTAssertEqual(source.routeReads, [run.uuid], "not read again")
        XCTAssertTrue(routeFixes(of: run).isEmpty)
    }

    func testTurningTheImportOffDropsTheRoutesStillToCome() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        await importWithRoutes([run])

        await importer.setEnabled(false)
        source.routes[run.uuid] = route(of: run)
        now += 600
        await importer.setEnabled(true)

        XCTAssertTrue(settings.importWorkoutRoutes)
        XCTAssertEqual(source.routeReads, [run.uuid], "not read again")
        XCTAssertTrue(routeFixes(of: run).isEmpty)
    }

    func testARouteBeingReadWhenRoutesAreTurnedOffStaysOnThePhone() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        source.routes[run.uuid] = route(of: run)
        source.duringRouteRead = { [unowned self] in await importer.setRoutesEnabled(false) }

        await importWithRoutes([run])

        XCTAssertEqual(source.routeReads, [run.uuid])
        XCTAssertFalse(settings.importWorkoutRoutes)
        XCTAssertTrue(routeFixes(of: run).isEmpty)
        XCTAssertTrue(requests.allSatisfy { $0["type"] as? String != "location_stream" })
    }

    func testAWorkoutGoneFromHealthStopsWaitingForItsRoute() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        source.routes[run.uuid] = []
        await importWithRoutes([run])

        now += 600
        await importer.importNew()

        XCTAssertEqual(source.routeReads, [run.uuid], "read once")
        XCTAssertTrue(routeFixes(of: run).isEmpty)
        XCTAssertEqual(importer.lastSummary, "No workouts found")
    }

    func testARouteWithNoPointKeptIsReadOnce() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        let points = route(of: run)
        source.routes[run.uuid] = points
        zones.add(PrivacyZone(name: "Hotel", lat: points[2].coordinate.latitude, lon: points[2].coordinate.longitude,
                              radiusM: 500, kind: .lodging))
        await importWithRoutes([run])

        now += 600
        await importer.importNew()

        XCTAssertEqual(source.routeReads, [run.uuid])
        XCTAssertTrue(routeFixes(of: run).isEmpty, "every point is in the zone")
        XCTAssertEqual(importer.lastSummary, "No workouts found")
    }

    func testAnIndoorWorkoutHasNoRouteToWaitFor() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        await importWithRoutes([workout(startingAgo: 3_600, indoor: true)])
        XCTAssertTrue(source.routeReads.isEmpty)
    }

    func testTheRouteOfADeletedWorkoutStaysOnThePhone() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        await importWithRoutes([run])
        store.deleteEverywhere(workoutEvents)
        XCTAssertEqual(WorkoutRouteBacklog.load(from: fixture.defaults), WorkoutRouteBacklog(), "at once, also offline")

        // The deletion still waits, so the server knows nothing of it.
        source.routes[run.uuid] = route(of: run)
        await importer.importNew()

        XCTAssertEqual(source.routeReads, [run.uuid], "not read once the workout is gone")
        XCTAssertTrue(routeFixes(of: run).isEmpty)
    }

    func testAWorkoutDeletedForGoodBeforeItWasSentTakesItsRouteWithIt() async {
        settings.autoSend = false
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        await importWithRoutes([run])
        store.delete(workoutEvents)
        XCTAssertEqual(WorkoutRouteBacklog.load(from: fixture.defaults), WorkoutRouteBacklog())

        source.routes[run.uuid] = route(of: run)
        await importer.importNew()

        XCTAssertTrue(fixture.allEvents.isEmpty)
        XCTAssertTrue(website.asked.isEmpty)
    }

    /// As "Clear sent" and "Remove from this phone" do, which leave the
    /// workout on the published page.
    func testTheRouteOfAWorkoutClearedFromThePhoneStillJoinsItsTrip() async {
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        await importWithRoutes([run])
        store.delete(workoutEvents)
        XCTAssertTrue(workoutEvents.isEmpty)

        // As long as the server cannot say that it still has the workout, the route waits.
        now += WorkoutRouteBacklog.patience + 1
        source.routes[run.uuid] = route(of: run)
        website.answers = [.failure(URLError(.notConnectedToInternet))]
        await importer.importNew()
        XCTAssertEqual(source.routeReads, [run.uuid])
        XCTAssertEqual(importer.lastSummary, "No new workouts · 1 route still to come")

        await importer.importNew()
        XCTAssertEqual(routeFixes(of: run).map(\.tripId), Array(repeating: trip.id, count: 5))
        XCTAssertEqual(routeFixes(of: run).map(\.status), Array(repeating: .sent, count: 5))
        XCTAssertTrue(workoutEvents.isEmpty, "the workout is not added again")
    }

    /// Removing it leaves it on the page if the server received it.
    func testTheRouteOfAWorkoutRemovedBeforeItsSendWasConfirmedJoinsItsTripToo() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        source.routes[run.uuid] = route(of: run)
        queue([run])
        losesAnswers = true
        await importer.setEnabled(true)
        store.delete(workoutEvents)
        losesAnswers = false

        await importer.setRoutesEnabled(true)

        XCTAssertEqual(website.asked, [WorkoutIdentity.eventId(forWorkout: run.uuid)])
        XCTAssertEqual(routeFixes(of: run).count, 5)
    }

    /// Removed after a send that never arrived, the workout is on no page.
    func testTheRouteOfAWorkoutTheServerNeverReceivedStaysInHealthOnceTheWorkoutIsRemoved() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        isOffline = true
        await importWithRoutes([run])
        XCTAssertEqual(workoutEvents.map(\.status), [.failed])
        store.delete(workoutEvents)
        isOffline = false

        source.routes[run.uuid] = route(of: run)
        await importer.importNew()

        XCTAssertEqual(website.asked.last, WorkoutIdentity.eventId(forWorkout: run.uuid))
        XCTAssertTrue(source.routeReads.isEmpty)
        XCTAssertTrue(fixture.allEvents.isEmpty)
        XCTAssertEqual(WorkoutRouteBacklog.load(from: fixture.defaults), WorkoutRouteBacklog())
    }

    func testAWorkoutClearedWhileItsRouteIsReadLeavesTheRoute() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        await importWithRoutes([run])
        source.routes[run.uuid] = route(of: run)
        source.duringRouteRead = { [unowned self] in store.delete(workoutEvents) }

        await importer.importNew()

        XCTAssertTrue(workoutEvents.isEmpty)
        XCTAssertEqual(routeFixes(of: run).count, 5)
    }

    func testAWorkoutClearedWhileTheServerIsAskedLeavesItsRouteForTheNextImport() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        await importWithRoutes([run])
        source.routes[run.uuid] = route(of: run)
        website.beforeAnswer = { [unowned self] in store.delete(workoutEvents) }

        await importer.importNew()
        XCTAssertEqual(importer.lastSummary, "No new workouts · 1 route still to come")
        await importer.importNew()
        XCTAssertEqual(routeFixes(of: run).count, 5)
    }

    func testAFailedRouteReadIsTriedAgain() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        source.routes[run.uuid] = route(of: run)
        source.routeError = WorkoutSourceError.locked
        await importWithRoutes([run])
        XCTAssertTrue(routeFixes(of: run).isEmpty)
        XCTAssertEqual(importer.lastSummary,
                       "No new workouts · 1 route still to come · Route not read: Health data is locked")

        source.routeError = nil
        await importer.importNew()
        XCTAssertEqual(routeFixes(of: run).count, 5)
    }

    func testRoutePointsInAPrivacyZoneStayOnThePhone() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        let points = route(of: run, points: 8)
        source.routes[run.uuid] = points
        // Added after the importer was made: the zones are read at import time.
        zones.add(PrivacyZone(name: "Hotel", lat: points[2].coordinate.latitude, lon: points[2].coordinate.longitude,
                              radiusM: 120, kind: .lodging))
        zones.add(PrivacyZone(name: "Friend's flat", lat: points[6].coordinate.latitude,
                              lon: points[6].coordinate.longitude, radiusM: 20, kind: .lodging,
                              maskTo: PrivacyZone.MaskPoint(lat: 35.0, lon: 135.76, name: "Kyoto")))

        await importWithRoutes([run])

        let filter = zones.filter
        let outside = points.filter { !filter.excludes(lat: $0.coordinate.latitude, lon: $0.coordinate.longitude) }
        XCTAssertEqual(outside.count, 4, "three points in the hotel's zone, and one in a decoy zone not yet confirmed")
        XCTAssertEqual(Set(routeFixes(of: run).map(\.createdAt)), Set(outside.map(\.timestamp)))
    }

    func testRoutePointsInAPauseAnOlderBuildRecordedAreDropped() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        let points = route(of: run)
        source.routes[run.uuid] = points
        // The trip record of an older build kept only the pause in progress; its markers stayed on the phone.
        store.create(type: .tripPause, createdAt: points[1].timestamp)
        store.create(type: .tripResume, createdAt: points[3].timestamp)
        store.create(type: .tripPause, createdAt: points[0].timestamp, trip: .fixed(UUID()))

        await importWithRoutes([run])

        XCTAssertEqual(routeFixes(of: run).map(\.createdAt).sorted(), [points[0], points[4]].map(\.timestamp),
                       "a pause of another trip leaves the first point alone")
    }

    func testRoutePointsInAPauseAnOlderBuildRecordedAreDroppedAfterItsMarkersAreCleared() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        let points = route(of: run)
        source.routes[run.uuid] = points
        // The trip record of an older build kept only the pause in progress; "Clear sent" then took the markers.
        let markers = [store.create(type: .tripPause, createdAt: points[1].timestamp),
                       store.create(type: .tripResume, createdAt: points[3].timestamp)]
        for marker in markers { marker.status = .sent }
        store.delete(markers)

        await importWithRoutes([run])

        XCTAssertEqual(routeFixes(of: run).map(\.createdAt).sorted(), [points[0], points[4]].map(\.timestamp))
    }

    func testRoutePointsAfterAResumeAreKeptWhenAnOlderBuildsPauseMarkerWasClearedDuringThePause() async {
        let start = now.addingTimeInterval(-7_200)
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: start)
        // An older build stamped the pause marker a moment after the trip's pause, and "Clear sent" took it.
        trips.pauseTrip(trackingWasOn: true, at: start + 600)
        let marker = store.create(type: .tripPause, createdAt: start + 601)
        marker.status = .sent
        store.delete([marker])
        trips.resumeTrip(at: start + 1_200)
        let run = workout(startingAgo: 3_600)
        source.routes[run.uuid] = route(of: run)

        await importWithRoutes([run])

        XCTAssertEqual(routeFixes(of: run).count, 5)
    }

    func testARouteReadAfterThePhonesTrackWasDeletedLeavesThatStretchOut() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        let points = route(of: run, points: 30)
        // The phone tracked the first 50 s of the run.
        let session = UUID()
        let phoneFixes = points[...5].map {
            store.create(type: .locationStream, createdAt: $0.timestamp, metadata: LocationService.metadata(for: $0),
                         streamSessionId: session)
        }
        await importWithRoutes([run])
        store.deleteEverywhere(phoneFixes)

        source.routes[run.uuid] = points
        await importer.importNew()

        XCTAssertEqual(routeFixes(of: run).map(\.createdAt).sorted(), points[12...].map(\.timestamp),
                       "more than 60 s after the deleted stretch")
    }

    func testARouteFillsTheGapInARecordingClearedFromThePhone() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        let points = route(of: run, points: 30)
        source.routes[run.uuid] = points
        // One recording of the phone, which camped from 10 minutes before the run until 330 s into it.
        let session = UUID()
        let phoneFixes = [-610, -600, 330].map { (offset: TimeInterval) in
            store.create(type: .locationStream, createdAt: run.start.addingTimeInterval(offset),
                         metadata: LocationService.metadata(for: points[0]), streamSessionId: session)
        }
        for fix in phoneFixes { fix.status = .sent }
        store.delete(phoneFixes)

        await importWithRoutes([run])

        XCTAssertEqual(routeFixes(of: run).map(\.createdAt).sorted(), points[...26].map(\.timestamp),
                       "only the points within 60 s of a cleared fix stay on the phone")
    }

    func testAWorkoutDeletedWhileItsRouteIsReadLeavesNothingToSend() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        await importWithRoutes([])
        let run = workout(startingAgo: 3_600)
        queue([run])
        source.routes[run.uuid] = route(of: run)
        source.duringRouteRead = { [unowned self] in store.deleteEverywhere(workoutEvents) }

        await importer.importNew()

        XCTAssertEqual(source.routeReads, [run.uuid])
        XCTAssertTrue(fixture.allEvents.isEmpty, "no workout and no route fixes")
        XCTAssertTrue(requests.isEmpty)
    }

    // MARK: Privacy zones that cannot be read

    /// A launch that cannot read the zones stored on the phone, which were in
    /// sync with the server before. The server cannot be reached for now.
    private func launchWithoutTheZones() async {
        await zones.sync()   // the one that began with the store, if it still runs
        serverZones = #"{"zones":[],"version":1}"#
        await zones.sync()
        serverZones = nil
        fixture.defaults.set(Data("[{}]".utf8), forKey: "privacyZones.list")
        makeImporter()
        await zones.sync()
        XCTAssertEqual(zones.gap, .unread)
    }

    /// The server's list after the owner added a hotel at `place` on another device.
    private func zoneList(withAHotelAt place: CLLocation) -> String {
        let center = #"{"lat":\#(place.coordinate.latitude),"lon":\#(place.coordinate.longitude)}"#
        return #"{"zones":[{"id":"hotel","name":"Hotel","center":\#(center),"radiusM":150,"kind":"lodging"}],"#
            + #""version":2}"#
    }

    func testWithoutThePrivacyZonesAWorkoutIsSentAndItsRouteIsNotRead() async {
        await launchWithoutTheZones()
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        source.routes[run.uuid] = route(of: run)

        await importWithRoutes([run])

        XCTAssertEqual(requests.map { $0["type"] as? String }, ["workout"])
        XCTAssertEqual(workoutEvents.first?.metadata, WorkoutEnvelope(run).metadata)
        XCTAssertTrue(source.routeReads.isEmpty)
        XCTAssertTrue(routeFixes(of: run).isEmpty)
        XCTAssertEqual(importer.lastSummary, "No new workouts · 1 route still to come")
        XCTAssertTrue(importer.routesWaitForZones)
    }

    func testAnIndoorWorkoutHasNoRouteThatWaitsForThePrivacyZones() async {
        await launchWithoutTheZones()
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))

        await importWithRoutes([workout(startingAgo: 3_600, indoor: true)])

        XCTAssertEqual(workoutEvents.count, 1)
        XCTAssertFalse(importer.routesWaitForZones)
    }

    func testARouteWaitsForThePrivacyZonesPast24HoursAndIsReadWithThem() async {
        await launchWithoutTheZones()
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        let points = route(of: run)
        source.routes[run.uuid] = points
        await importWithRoutes([run])

        now += WorkoutRouteBacklog.patience + 1
        await importer.importNew()
        await importer.importNew()
        XCTAssertTrue(source.routeReads.isEmpty)

        serverZones = zoneList(withAHotelAt: points[0])
        await zones.sync()
        XCTAssertEqual(zones.zones.map(\.name), ["Hotel"])
        XCTAssertFalse(importer.routesWaitForZones)
        await importer.importNew()

        XCTAssertEqual(source.routeReads, [run.uuid])
        XCTAssertEqual(routeFixes(of: run).map(\.createdAt).sorted(), points[2...].map(\.timestamp),
                       "without the two points in the hotel's zone")
        XCTAssertEqual(importer.lastSummary, "Added 3 route points")
    }

    func testAWorkoutListedForTheRoutesSwitchWaitsForThePrivacyZonesToo() async {
        await launchWithoutTheZones()
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        source.routes[run.uuid] = route(of: run)
        queue([run])
        await importer.setEnabled(true)
        XCTAssertFalse(importer.routesWaitForZones, "routes are off")

        now += WorkoutRouteBacklog.patience + 1
        await importer.importNew()
        serverZones = #"{"zones":[],"version":1}"#
        await zones.sync()
        await importer.setRoutesEnabled(true)

        XCTAssertEqual(routeFixes(of: run).count, 5)
    }

    func testARouteBeingReadWhenAPrivacyZoneGoesMissingWaitsForIt() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        source.routes[run.uuid] = route(of: run)
        source.duringRouteRead = { [unowned self] in zonesAreMissing = true }
        await importWithRoutes([run])
        XCTAssertEqual(source.routeReads, [run.uuid])
        XCTAssertTrue(routeFixes(of: run).isEmpty)
        XCTAssertTrue(importer.routesWaitForZones)

        zonesAreMissing = false
        source.duringRouteRead = nil
        await importer.importNew()
        XCTAssertEqual(routeFixes(of: run).count, 5)
    }

    func testAZoneThatArrivesWhileARouteIsReadAppliesToIt() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        await zones.sync()
        serverZones = #"{"zones":[],"version":1}"#
        await zones.sync()
        let run = workout(startingAgo: 3_600)
        let points = route(of: run)
        source.routes[run.uuid] = points
        source.duringRouteRead = { [unowned self] in
            serverZones = zoneList(withAHotelAt: points[0])
            await zones.sync()
        }

        await importWithRoutes([run])

        XCTAssertEqual(zones.zones.map(\.name), ["Hotel"])
        XCTAssertEqual(source.routeReads, [run.uuid])
        XCTAssertEqual(routeFixes(of: run).map(\.createdAt).sorted(), points[2...].map(\.timestamp),
                       "without the two points in the hotel's zone")
    }

    // MARK: Deleted trips and workouts

    func testAWorkoutOfADeletedTripStaysInHealth() async {
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        await importWithRoutes([])
        // Deleted on the website before the watch has synced the run.
        trips.markDeleted(trip.id, at: now)
        let run = workout(startingAgo: 3_600)
        source.routes[run.uuid] = route(of: run)

        queue([run])
        await importer.importNew()

        XCTAssertTrue(fixture.allEvents.isEmpty)
        XCTAssertTrue(source.routeReads.isEmpty)
        XCTAssertTrue(requests.isEmpty)
        XCTAssertEqual(importer.lastSummary, "No new workouts · 1 outside a trip")
    }

    func testTheRouteOfAWorkoutWhoseTripWasDeletedOnTheWebsiteIsNotRead() async {
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        await importWithRoutes([run])

        trips.markDeleted(trip.id, at: now)
        source.routes[run.uuid] = route(of: run)
        await importer.importNew()

        XCTAssertEqual(source.routeReads, [run.uuid], "once, before the trip was deleted")
        XCTAssertTrue(routeFixes(of: run).isEmpty)
        XCTAssertEqual(workoutEvents.count, 1, "the workout stays on the phone with its trip")
        XCTAssertEqual(WorkoutRouteBacklog.load(from: fixture.defaults), WorkoutRouteBacklog())
    }

    func testARouteBeingReadWhenItsTripIsDeletedOnTheWebsiteStoresNothing() async {
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        await importWithRoutes([])
        let run = workout(startingAgo: 3_600)
        source.routes[run.uuid] = route(of: run)
        source.duringRouteRead = { [unowned self] in trips.markDeleted(trip.id, at: now) }

        queue([run])
        await importer.importNew()

        XCTAssertEqual(source.routeReads, [run.uuid])
        XCTAssertTrue(routeFixes(of: run).isEmpty)
        XCTAssertEqual(workoutEvents.map(\.status), [.pending], "stored before the deletion, and not sent after it")
        XCTAssertTrue(requests.isEmpty)
    }

    func testARouteBeingReadWhenThePhoneDeletesItsTripStoresNothing() async throws {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        await importWithRoutes([])
        let trip = try XCTUnwrap(trips.endTrip(at: now))
        let run = workout(startingAgo: 3_600)
        source.routes[run.uuid] = route(of: run)
        source.duringRouteRead = { [unowned self] in await producer.deleteTrip(trip.id)?.value }

        queue([run])
        await importer.importNew()

        XCTAssertEqual(source.routeReads, [run.uuid])
        XCTAssertEqual(requests.map { $0["type"] as? String }, ["trip_delete"])
        XCTAssertEqual(fixture.allEvents.map(\.type), [.tripDelete], "the workout left with its trip")
    }

    /// A deletion that waits can be discarded or refused, and the trip is then back as it was.
    func testARouteWaitsWithTheDeletionOfItsTripAndIsReadWhenTheTripIsBack() async throws {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        await importWithRoutes([run])
        let trip = try XCTUnwrap(trips.endTrip(at: now))
        settings.autoSend = false
        let deletion = try XCTUnwrap(store.deleteTrip(trip.id))
        source.routes[run.uuid] = route(of: run)

        now += WorkoutRouteBacklog.patience + 1
        await importer.importNew()
        XCTAssertEqual(source.routeReads, [run.uuid], "not read while the deletion waits")
        XCTAssertEqual(importer.lastSummary, "No workouts found", "no route is to come to a deleted trip")

        store.delete(deletion)
        await importer.importNew()
        XCTAssertEqual(routeFixes(of: run).count, 5)
    }

    func testTheRouteOfAWorkoutDeletedOnTheWebsiteStaysInHealth() async throws {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        await importWithRoutes([run])
        let event = try XCTUnwrap(workoutEvents.first)
        // Nothing tells the phone before it asks.
        deletedOnWebsite = [event.id]

        source.routes[run.uuid] = route(of: run)
        await importer.importNew()

        XCTAssertEqual(source.routeReads, [run.uuid], "once, before the workout was deleted")
        XCTAssertTrue(routeFixes(of: run).isEmpty)
        XCTAssertTrue(event.deletedOnWebsite)
        XCTAssertEqual(importer.lastSummary, "No workouts found")
        XCTAssertEqual(WorkoutRouteBacklog.load(from: fixture.defaults), WorkoutRouteBacklog())
    }

    func testARouteBeingReadWhenItsWorkoutTurnsOutToBeDeletedOnTheWebsiteStoresNothing() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        source.routes[run.uuid] = route(of: run)
        // The workout's screen, opened during the read, asks as well.
        source.duringRouteRead = { [unowned self] in
            deletedOnWebsite = Set(workoutEvents.map(\.id))
            for workout in workoutEvents { _ = await eventState.check(workout) }
        }

        await importWithRoutes([run])

        XCTAssertEqual(workoutEvents.map(\.deletedOnWebsite), [true])
        XCTAssertEqual(source.routeReads, [run.uuid])
        XCTAssertTrue(routeFixes(of: run).isEmpty)
    }

    func testTheRouteOfAWorkoutClearedFromThePhoneAndDeletedOnTheWebsiteStaysInHealth() async throws {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        await importWithRoutes([run])
        deletedOnWebsite = [try XCTUnwrap(workoutEvents.first).id]
        store.delete(workoutEvents)

        source.routes[run.uuid] = route(of: run)
        await importer.importNew()

        XCTAssertEqual(source.routeReads, [run.uuid], "once, before the workout was deleted")
        XCTAssertTrue(routeFixes(of: run).isEmpty)
        XCTAssertEqual(WorkoutRouteBacklog.load(from: fixture.defaults), WorkoutRouteBacklog())
    }

    func testAWorkoutWhoseSendHadNoAnswerCanHaveBeenDeletedOnTheWebsite() async throws {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        source.routes[run.uuid] = route(of: run)
        queue([run])
        losesAnswers = true
        await importer.setEnabled(true)
        let event = try XCTUnwrap(workoutEvents.first)
        XCTAssertEqual(event.status, .failed)
        deletedOnWebsite = [event.id]

        await importer.setRoutesEnabled(true)

        XCTAssertEqual(website.asked, [event.id])
        XCTAssertTrue(source.routeReads.isEmpty)
        XCTAssertTrue(routeFixes(of: run).isEmpty)
    }

    func testAWorkoutNeverSentCannotHaveBeenDeletedOnTheWebsite() async {
        settings.autoSend = false
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        source.routes[run.uuid] = route(of: run)

        await importWithRoutes([run])

        XCTAssertTrue(website.asked.isEmpty)
        XCTAssertEqual(routeFixes(of: run).count, 5)
    }

    func testTheAnswerAboutAWorkoutTellsThatItsTripWasDeleted() async {
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        await importWithRoutes([run])

        website.answers = [.success(.tripDeleted)]
        source.routes[run.uuid] = route(of: run)
        await importer.importNew()

        XCTAssertEqual(trips.deletedMark(of: trip.id), .confirmed)
        XCTAssertTrue(routeFixes(of: run).isEmpty)
        XCTAssertEqual(WorkoutRouteBacklog.load(from: fixture.defaults), WorkoutRouteBacklog())
    }

    func testARouteWaitsPast24HoursUntilTheServerAnswersAboutItsWorkout() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        await importWithRoutes([run])
        XCTAssertFalse(importer.routesWaitForServer)

        now += WorkoutRouteBacklog.patience + 1
        source.routes[run.uuid] = route(of: run)
        let failures: [Error] = [URLError(.notConnectedToInternet), EventStateError.http(500),
                                 EventStateError.notConfigured]
        for error in failures {
            website.answers = [.failure(error)]
            await importer.importNew()
            XCTAssertEqual(source.routeReads, [run.uuid], "\(error)")
            XCTAssertEqual(importer.lastSummary, "No new workouts · 1 route still to come", "\(error)")
            XCTAssertTrue(importer.routesWaitForServer, "\(error)")
        }

        await importer.importNew()
        XCTAssertEqual(routeFixes(of: run).count, 5)
        XCTAssertFalse(importer.routesWaitForServer)
    }

    func testTheNoticesInSettingsEndWithTheLastRouteThatWaits() async throws {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        await importWithRoutes([workout(startingAgo: 3_600), workout(startingAgo: 1_800)])
        website.answers = [.failure(URLError(.timedOut)), .failure(URLError(.timedOut))]
        await importer.importNew()
        XCTAssertTrue(importer.routesWaitForServer)

        store.deleteEverywhere([try XCTUnwrap(workoutEvents.first)])
        XCTAssertTrue(importer.routesWaitForServer, "the other workout's route still waits")
        zonesAreMissing = true
        XCTAssertTrue(importer.routesWaitForZones)

        store.deleteEverywhere(workoutEvents.filter { !store.trips.isDeleted($0.tripId) })
        XCTAssertFalse(importer.routesWaitForZones)
        XCTAssertFalse(importer.routesWaitForServer)
    }

    /// The server runs few requests at once, and the phone's uploads need some of them.
    func testAtMostFourWorkoutsAreAskedAboutAtOnce() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let runs = (0..<10).map { workout(startingAgo: Double(7_000 - $0 * 600), lasting: 300) }
        for run in runs { source.routes[run.uuid] = route(of: run) }
        queue(runs)
        await importer.setEnabled(true)
        website.delay = .milliseconds(30)

        await importer.setRoutesEnabled(true)

        XCTAssertEqual(website.mostAtOnce, 4)
        XCTAssertEqual(website.asked, runs.map { WorkoutIdentity.eventId(forWorkout: $0.uuid) })
        XCTAssertEqual(runs.map { routeFixes(of: $0).count }, Array(repeating: 5, count: 10))
    }

    func testAServerThatDoesNotAnswerIsAskedAboutTheFirstFourWorkoutsOnly() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let runs = (0..<10).map { workout(startingAgo: Double(7_000 - $0 * 600), lasting: 300) }
        for run in runs { source.routes[run.uuid] = route(of: run) }
        queue(runs)
        await importer.setEnabled(true)
        isOffline = true

        await importer.setRoutesEnabled(true)
        XCTAssertEqual(website.asked.count, 4)
        XCTAssertTrue(source.routeReads.isEmpty)
        XCTAssertEqual(importer.lastSummary, "No new workouts · 10 routes still to come")
        XCTAssertTrue(importer.routesWaitForServer)

        // One answer in a group is enough to go on.
        isOffline = false
        website.answers = Array(repeating: .failure(URLError(.timedOut)), count: 3)
        await importer.importNew()
        XCTAssertEqual(importer.lastSummary, "Added 35 route points · 3 routes still to come")
        XCTAssertEqual(website.asked.count, 14)
    }

    func testEachWorkoutIsAskedAboutOnceInAnImportAndAllAtOnce() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let first = workout(startingAgo: 3_600), second = workout(startingAgo: 3_000)
        queue([first, second])
        await importer.setEnabled(true)
        source.routes[first.uuid] = route(of: first, points: 30)
        source.routes[second.uuid] = route(of: second, points: 30)
        var askedBeforeTheFirstAnswer = 0
        website.beforeAnswer = { [unowned self] in
            let end = Date() + 5
            while website.asked.count < 2, Date() < end { try? await Task.sleep(for: .milliseconds(20)) }
            askedBeforeTheFirstAnswer = website.asked.count
        }

        await importer.setRoutesEnabled(true)

        XCTAssertEqual(askedBeforeTheFirstAnswer, 2)
        XCTAssertEqual(Set(website.asked), Set([first, second].map { WorkoutIdentity.eventId(forWorkout: $0.uuid) }))
        XCTAssertEqual(website.asked.count, 2)
        XCTAssertFalse(routeFixes(of: first).isEmpty)
        XCTAssertFalse(routeFixes(of: second).isEmpty)
    }

    func testRoutesTurnedOffWhileTheServerIsAskedStayInHealth() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        await importWithRoutes([run])
        source.routes[run.uuid] = route(of: run)
        website.beforeAnswer = { [unowned self] in await importer.setRoutesEnabled(false) }

        await importer.importNew()

        XCTAssertEqual(source.routeReads, [run.uuid], "not read again")
        XCTAssertTrue(routeFixes(of: run).isEmpty)
    }

    // MARK: The phone's own fixes

    func testRoutePointsWithinAMinuteOfThePhonesOwnFixesAreDropped() async {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-7_200))
        let run = workout(startingAgo: 3_600)
        let points = route(of: run, points: 12)
        source.routes[run.uuid] = points
        // The phone took a fix 30 s before the workout started.
        store.create(type: .locationStream, createdAt: run.start.addingTimeInterval(-30),
                     metadata: LocationService.metadata(for: points[0]))

        await importWithRoutes([run])

        XCTAssertEqual(routeFixes(of: run).map(\.createdAt).sorted(), points[4...].map(\.timestamp),
                       "the points up to 30 s into the workout are within a minute of it")
    }
}
