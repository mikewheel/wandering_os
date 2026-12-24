import CoreLocation
import XCTest
@testable import BasicEventProducer

/// The app's location tracking, with a stand-in for CoreLocation: what it
/// records, what it does without permission or without the privacy zones,
/// when a launch starts it again, and what a launch by Health does.
@MainActor
final class LocationStreamEngineTests: XCTestCase {
    private var app: TrackingApp!

    override func setUp() async throws {
        app = TrackingApp(try StoreFixture())
        app.trips.startTrip(named: "Kyoto", publishWhileLive: true)
    }

    private func zone(at latitude: Double) -> PrivacyZone {
        PrivacyZone(name: "Hotel", lat: latitude, lon: TrackingApp.longitude, kind: .lodging)
    }

    // MARK: Recording

    func testAFixInsideAPrivacyZoneIsNeverQueued() async {
        app.zones.add(zone(at: 35.0))
        app.engine.start()

        app.location.send(latitude: 35.0)
        app.location.send(latitude: 35.1)
        await waitUntil("the fix outside the zone is recorded") { app.engine.sessionFixCount == 1 }

        XCTAssertEqual(app.engine.sessionDroppedCount, 1)
        XCTAssertEqual(app.fixture.allEvents.map(\.latitude), [35.1])
        XCTAssertEqual(app.fixture.allEvents.map(\.tripId), [app.trips.activeTrip?.id])
        XCTAssertEqual(app.fixture.allEvents.map(\.streamSessionId), [app.engine.currentSessionId])
    }

    /// During a trip only tracking has a fresh fix.
    func testAVoiceMemoTakesItsPlaceFromTracking() async {
        app.engine.start()
        app.location.send(latitude: 35.1)
        await waitUntil("a fix is in hand") { app.engine.latestFix != nil }
        let idle = LocationService(manager: SilentLocationManager(.authorizedWhenInUse))
        XCTAssertEqual(CaptureGeotagger.placeInHand(location: idle, engine: app.engine, zones: app.zones),
                       MediaOrigin.Place(latitude: 35.1, longitude: TrackingApp.longitude, altitude: 40,
                                         horizontalAccuracy: 6))
    }

    func testASessionBeginsWithAPositionAtMostAMinuteOld() async {
        app.engine.start()
        // The last ones CoreLocation knew, which it hands over first.
        app.location.send(latitude: 35.0, speed: 0, at: Date(timeIntervalSinceNow: -7_200))
        app.location.send(latitude: 35.1, speed: 0, at: Date(timeIntervalSinceNow: -90))
        app.location.send(latitude: 35.2, speed: 0, at: Date(timeIntervalSinceNow: -30))
        await waitUntil("a position is recorded") { app.engine.sessionFixCount == 1 }

        XCTAssertEqual(app.fixture.allEvents.map(\.latitude), [35.2])
        XCTAssertEqual(app.engine.phase, .streaming, "the time since the first was not spent at rest")
    }

    func testTrackingHoldsABackgroundSessionUntilItStops() {
        app.engine.start()
        XCTAssertEqual(app.location.backgroundSessions, 1)
        app.engine.stop()
        XCTAssertEqual(app.location.backgroundSessions, 0)
    }

    // MARK: Permission

    func testWithoutPermissionTrackingStaysOffAndSaysWhy() {
        app.location.authorization = .denied
        app.engine.start()
        XCTAssertFalse(app.engine.isStreaming)
        XCTAssertNotNil(app.engine.lastError)
        XCTAssertEqual(app.location.streams, 0)
        XCTAssertEqual(app.location.backgroundSessions, 0)
    }

    func testTheFirstStartAsksForPermission() {
        app.location.authorization = .notDetermined
        app.engine.start()
        XCTAssertEqual(app.location.permissionRequests, 1)
        XCTAssertTrue(app.engine.isStreaming)
    }

    // MARK: Privacy zones that cannot be read

    /// The next launch cannot read the zones stored on the phone.
    private func damageTheStoredZones() {
        app.fixture.defaults.set(Data("[{}]".utf8), forKey: "privacyZones.list")
    }

    private func assertNoTrackingWithoutTheZones(_ what: String, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertFalse(app.engine.isStreaming, what, file: file, line: line)
        XCTAssertEqual(app.location.streams, 0, what, file: file, line: line)
        XCTAssertEqual(app.engine.lastError, LocationError.zonesUnknown.errorDescription, what, file: file, line: line)
    }

    private let server = "https://example.test/v1/produce"

    func testTheSwitchWaitsForTheZones() async {
        app.fixture.settings.produceURLString = server
        await app.zones.sync()
        damageTheStoredZones()
        app = app.relaunched()
        app.engine.start()
        assertNoTrackingWithoutTheZones("the switch")

        await app.zones.sync()
        app.engine.start()
        XCTAssertTrue(app.engine.isStreaming, "the zones have come from the server")
        XCTAssertNil(app.engine.lastError)
    }

    func testTheSwitchWaitsForTheOwnerWhenAZoneIsLost() async {
        app.zones.add(zone(at: 35.0))   // and the server never had it
        damageTheStoredZones()
        app = app.relaunched()
        app.fixture.settings.produceURLString = server
        await app.zones.sync()
        app.engine.start()
        assertNoTrackingWithoutTheZones("after a sync")

        app.zones.add(zone(at: 35.0))
        app.zones.confirmList()
        app.engine.start()
        app.location.send(latitude: 35.0)
        app.location.send(latitude: 35.1)
        await waitUntil("the fix outside the zone is recorded") { app.engine.sessionFixCount == 1 }
        XCTAssertEqual(app.engine.sessionDroppedCount, 1)
    }

    func testResumeWaitsForTheZones() async {
        app.engine.start()
        app.lifecycle.pause()
        damageTheStoredZones()
        app = app.relaunched()
        app.fixInHand = CLLocation(latitude: 35.0, longitude: TrackingApp.longitude)
        await app.lifecycle.resume()?.value
        assertNoTrackingWithoutTheZones("Resume")
        XCTAssertEqual(app.lastMarker?.type, .tripResume)
        XCTAssertNil(app.lastMarker?.latitude, "the phone may be inside a zone that is missing")

        app.zones.confirmList()
        await app.lifecycle.pause()?.value
        XCTAssertEqual(app.lastMarker?.type, .tripPause)
        XCTAssertEqual(app.lastMarker?.latitude, 35.0)
    }

    // MARK: A launch that starts tracking again

    func testALaunchDuringATripStartsTrackingAgainAsANewSession() async throws {
        app.engine.start()
        app.location.send(latitude: 35.0)
        await waitUntil("a fix before the app stops") { app.engine.sessionFixCount == 1 }
        let trip = try XCTUnwrap(app.trips.activeTrip)
        let before = try XCTUnwrap(app.engine.currentSessionId)

        app = app.relaunched()
        XCTAssertEqual(app.engine.phase, .streaming)
        XCTAssertEqual(app.location.backgroundSessions, 1, "taken up at once, before anything is awaited")
        app.location.send(latitude: 35.1)
        await waitUntil("a fix after the launch") { app.engine.sessionFixCount == 1 }

        let after = try XCTUnwrap(app.engine.currentSessionId)
        XCTAssertNotEqual(before, after)
        XCTAssertEqual(app.location.streams, 1)
        XCTAssertEqual(app.fixture.allEvents.map(\.latitude), [35.0, 35.1])
        XCTAssertEqual(app.fixture.allEvents.map(\.streamSessionId), [before, after])
        XCTAssertEqual(app.fixture.allEvents.map(\.tripId), [trip.id, trip.id])
    }

    func testEveryLaunchDuringTheTripStartsItAgain() {
        app.engine.start()
        app = app.relaunched()
        app = app.relaunched()
        XCTAssertTrue(app.engine.isStreaming)
    }

    func testTrackingSwitchedOnBeforeTheTripGoesOnToo() {
        app.trips.endTrip()
        app.engine.start()
        app.trips.startTrip(named: "Osaka", publishWhileLive: true)
        app = app.relaunched()
        XCTAssertTrue(app.engine.isStreaming)
    }

    func testACampedPhoneWasTracking() async {
        app.engine.start()
        let arrival = Date()
        app.location.send(latitude: 35.0, speed: 0, at: arrival)
        app.location.send(latitude: 35.0, speed: 0,
                          at: arrival.addingTimeInterval(LocationStreamEngine.campDwellSeconds))
        await waitUntil("the phone camps") { app.engine.phase == .camped }

        app = app.relaunched()
        XCTAssertEqual(app.engine.phase, .streaming)
    }

    func testAZoneStoredOnThePhoneAppliesToTheFirstFixAfterALaunch() async {
        app.zones.add(zone(at: 35.0))
        app.engine.start()

        app = app.relaunched()
        app.location.send(latitude: 35.0)
        app.location.send(latitude: 35.1)
        await waitUntil("the fix outside the zone is recorded") { app.engine.sessionFixCount == 1 }
        XCTAssertEqual(app.engine.sessionDroppedCount, 1)
        XCTAssertEqual(app.fixture.allEvents.map(\.latitude), [35.1])
    }

    // MARK: A launch by Health

    /// The app, with the workout import on, as Health launches it in the
    /// background for a workout of the trip under way.
    private func launchedForAWorkout() -> TrackingApp {
        let workout = WorkoutSample(uuid: UUID(), activity: .hike, start: Date(), end: Date(timeIntervalSinceNow: 1_500),
                                    activeSeconds: 1_440, distanceMeters: 5_230, indoor: false,
                                    timeZoneIdentifier: "Asia/Tokyo", sourceProductType: "Watch7,1")
        return app.relaunched { $0.health.batches = [.success(WorkoutBatch(samples: [workout], anchor: nil))] }
    }

    func testALaunchForAWorkoutImportsItAndTrackingGoesOn() async {
        await app.workouts.setEnabled(true)
        app.engine.start()

        app = launchedForAWorkout()
        XCTAssertTrue(app.health.isObserving, "before anything that waits")
        XCTAssertTrue(app.engine.isStreaming)
        await app.health.workoutSaved()
        XCTAssertEqual(app.fixture.allEvents.map(\.type), [.workout])
        XCTAssertEqual(app.fixture.allEvents.map(\.tripId), [app.trips.activeTrip?.id])
        XCTAssertTrue(app.engine.isStreaming)
    }

    func testALaunchWatchesHealthBeforeTrackingBegins() async {
        await app.workouts.setEnabled(true)
        app.engine.start()

        var watchesHealth: Bool?
        app = app.relaunched { launched in
            launched.location.onBegin = { [health = launched.health] in watchesHealth = health.isObserving }
        }
        XCTAssertEqual(watchesHealth, true)
    }

    func testALaunchForAWorkoutLeavesTrackingOffDuringAPause() async {
        await app.workouts.setEnabled(true)
        app.engine.start()
        app.lifecycle.pause()

        app = launchedForAWorkout()
        await app.health.workoutSaved()
        XCTAssertEqual(app.fixture.allEvents.filter { $0.type == .workout }.map(\.tripId), [app.trips.activeTrip?.id])
        XCTAssertFalse(app.engine.isStreaming)
        XCTAssertEqual(app.location.backgroundSessions, 0)
    }

    func testALaunchWatchesHealthOnlyWhileTheImportIsOn() async {
        app = app.relaunched()
        XCTAssertFalse(app.health.isObserving, "never switched on")

        await app.workouts.setEnabled(true)
        app = app.relaunched()
        XCTAssertTrue(app.health.isObserving)

        await app.workouts.setEnabled(false)
        app = app.relaunched()
        XCTAssertFalse(app.health.isObserving, "switched off")
    }

    // MARK: A launch that leaves tracking off

    /// Tracking is off after this launch. It stays off at the next one too,
    /// when a trip is under way and nothing else keeps it from starting.
    private func assertALaunchLeavesTrackingOff(_ why: String, file: StaticString = #filePath, line: UInt = #line) {
        app = app.relaunched()
        XCTAssertFalse(app.engine.isStreaming, why, file: file, line: line)
        XCTAssertEqual(app.location.backgroundSessions, 0, why, file: file, line: line)

        app.trips.resumeTrip()
        if !app.trips.hasActiveTrip { app.trips.startTrip(named: "The next trip", publishWhileLive: true) }
        app = app.relaunched()
        XCTAssertFalse(app.engine.isStreaming, "\(why), at the launch after it", file: file, line: line)
    }

    func testTrackingThatWasNeverOnStaysOff() {
        assertALaunchLeavesTrackingOff("never switched on")
    }

    func testTrackingSwitchedOffStaysOff() {
        app.engine.start()
        app.engine.stop()
        assertALaunchLeavesTrackingOff("switched off")
    }

    func testTrackingWithoutATripStaysOff() {
        app.trips.endTrip()
        app.engine.start()
        assertALaunchLeavesTrackingOff("no trip")
    }

    func testTrackingStaysOffAfterTheTripEnded() {
        app.engine.start()
        app.lifecycle.end()
        assertALaunchLeavesTrackingOff("the trip ended")
    }

    func testTrackingStaysOffForADeletedTrip() throws {
        let trip = try XCTUnwrap(app.trips.activeTrip)
        app.engine.start()
        app = app.relaunched { $0.trips.waitingDeletions = [trip.id] }
        XCTAssertFalse(app.engine.isStreaming)
        assertALaunchLeavesTrackingOff("the trip is marked deleted")
    }

    func testATripDeletedElsewhereWhileTheAppWasClosedStopsTracking() async throws {
        let trip = try XCTUnwrap(app.trips.activeTrip)
        app.engine.start()
        app = app.relaunched { $0.server.answers[trip.id] = .success(.deleted) }
        XCTAssertTrue(app.engine.isStreaming, "until the server has answered")
        await app.questionAtLaunch?.value
        XCTAssertFalse(app.engine.isStreaming)
        assertALaunchLeavesTrackingOff("the trip is gone")
    }

    func testAQuestionWithoutAnAnswerIsAskedAgainWhenTheNetworkReturns() async throws {
        let trip = try XCTUnwrap(app.trips.activeTrip)
        app.engine.start()
        app = app.relaunched()   // the server cannot be reached
        await app.questionAtLaunch?.value
        XCTAssertTrue(app.engine.isStreaming)

        app.server.answers[trip.id] = .success(.deleted)
        await app.tripState.checkTrackedTrip()
        XCTAssertEqual(app.server.asked, [trip.id, trip.id])
        XCTAssertFalse(app.engine.isStreaming)

        app.trips.startTrip(named: "The next trip", publishWhileLive: true)
        await app.tripState.checkTrackedTrip()
        XCTAssertEqual(app.server.asked.count, 2, "nothing is asked while tracking is off")
    }

    func testAPausedTripStaysOffUntilItsResume() {
        app.engine.start()
        app.lifecycle.pause()

        app = app.relaunched()
        XCTAssertFalse(app.engine.isStreaming)
        app.lifecycle.resume()
        XCTAssertTrue(app.engine.isStreaming, "the trip remembers that tracking was on")

        app = app.relaunched()
        XCTAssertTrue(app.engine.isStreaming)
    }

    func testAnAppThatStoppedInTheMiddleOfAPauseStaysOff() {
        app.engine.start()
        app.trips.pauseTrip(trackingWasOn: true)   // stopped before tracking was
        assertALaunchLeavesTrackingOff("paused")
    }

    func testWithoutPermissionALaunchLeavesTrackingOffAndSaysWhy() {
        app.engine.start()
        app = app.relaunched { $0.location.authorization = .denied }
        XCTAssertFalse(app.engine.isStreaming)
        XCTAssertNotNil(app.engine.lastError)
        assertALaunchLeavesTrackingOff("permission given later, for something else")
    }

    func testALaunchLeavesTrackingOffWithoutTheZonesAndSaysWhy() {
        app.engine.start()
        damageTheStoredZones()
        app = app.relaunched()
        assertNoTrackingWithoutTheZones("the launch")
        app.fixture.defaults.removeObject(forKey: "privacyZones.list")
        assertALaunchLeavesTrackingOff("the zones can be read again")
    }

    /// Before the first unlock after a restart of the phone the app can read
    /// nothing it stored, and what it wrote then could replace it.
    func testALaunchThatCanReadNothingWritesNothing() throws {
        let locked = try StoreFixture()
        let keys = Set(locked.defaults.dictionaryRepresentation().keys)
        _ = TrackingApp(locked).relaunched()
        XCTAssertEqual(Set(locked.defaults.dictionaryRepresentation().keys), keys)
    }

    // MARK: Who calls it

    func testTheAppDelegateWatchesHealthAndStartsTracking() async {
        await app.workouts.setEnabled(true)
        app.engine.start()
        app = app.closed()
        let delegate = AppDelegate()
        delegate.launchWork = app.launchWork
        XCTAssertFalse(app.health.isObserving)

        XCTAssertTrue(delegate.application(.shared, didFinishLaunchingWithOptions: nil))
        XCTAssertTrue(app.health.isObserving)
        XCTAssertTrue(app.engine.isStreaming)
        XCTAssertEqual(app.location.backgroundSessions, 1)
    }

    /// The suite runs inside the app, whose delegate has its `LaunchWork` from
    /// `BasicEventProducerApp`. Without a trip, a launch clears the stored
    /// switch, which no other code does while tracking is off.
    func testTheAppGivesItsDelegateTheLaunchWork() throws {
        let stored = UserDefaults.standard
        try XCTSkipIf(stored.data(forKey: "trips.active") != nil, "the app on this simulator has a trip under way")
        addTeardownBlock { stored.removeObject(forKey: "locationStream.isOn") }
        stored.set(true, forKey: "locationStream.isOn")
        _ = UIApplication.shared.delegate?.application?(.shared, didFinishLaunchingWithOptions: nil)
        XCTAssertFalse(stored.bool(forKey: "locationStream.isOn"))
    }
}

/// The parts of the app that tracking needs, put together as
/// `BasicEventProducerApp` does.
@MainActor
private final class TrackingApp {
    static let longitude = 135.75

    let fixture: StoreFixture
    let location = FakeLocation()
    let producer: EventProducer
    let zones: PrivacyZoneStore
    let engine: LocationStreamEngine
    let server = FakeTripServer()
    let tripState: TripStateService
    let health = FakeWorkoutSource()
    let workouts: WorkoutImporter
    /// The question about the trip that the launch put to `server`.
    private(set) var questionAtLaunch: Task<Void, Never>?

    /// The phone's position when a trip marker is made.
    var fixInHand: CLLocation?

    var trips: TripManager { fixture.trips }
    var lastMarker: Event? { fixture.allEvents.last { [.tripPause, .tripResume].contains($0.type) } }

    init(_ fixture: StoreFixture) {
        self.fixture = fixture
        producer = EventProducer(settings: fixture.settings, store: fixture.store,
                                 network: { NetworkStatus(isOnline: false, isExpensive: false) })
        // The server answers once the settings name one. It has no zones.
        zones = PrivacyZoneStore(settings: fixture.settings, defaults: fixture.defaults, transport: { _ in
            (Data(#"{"zones":[],"version":1}"#.utf8), HTTPURLResponse.stub(200))
        })
        engine = LocationStreamEngine(settings: fixture.settings, store: fixture.store, producer: producer,
                                      zones: zones, defaults: fixture.defaults, host: location.host)
        tripState = TripStateService(trips: fixture.trips, store: fixture.store, client: server, tracking: engine,
                                     producer: producer, defaults: fixture.defaults)
        workouts = WorkoutImporter(settings: fixture.settings, trips: fixture.trips, store: fixture.store,
                                   producer: producer, source: health, filter: { [zones] in zones.filter },
                                   eventState: EventStateService(store: fixture.store, client: FakeEventServer(),
                                                                 tripState: tripState),
                                   defaults: fixture.defaults)
    }

    var launchWork: LaunchWork { LaunchWork(workouts: workouts, tracking: engine, trips: trips, tripState: tripState) }

    /// The app after it was closed, or ended by iOS, before its next launch
    /// has begun its work.
    func closed() -> TrackingApp { TrackingApp(StoreFixture(relaunching: fixture)) }

    /// The app after it was closed and launched again. `change` is what
    /// differs at this launch.
    func relaunched(_ change: (TrackingApp) -> Void = { _ in }) -> TrackingApp {
        let app = closed()
        change(app)
        app.questionAtLaunch = app.launchWork.begin()
        return app
    }

    var lifecycle: TripLifecycle {
        TripLifecycle(trips: trips, store: fixture.store, producer: producer, tracking: engine,
                      latestFix: { self.fixInHand }, requestFix: { nil }, filter: { [zones] in zones.filter })
    }
}

/// Stands in for CoreLocation. The test sets the permission and sends the
/// fixes.
@MainActor
private final class FakeLocation {
    var authorization = CLAuthorizationStatus.authorizedWhenInUse
    private(set) var permissionRequests = 0
    /// Background sessions begun and not ended.
    private(set) var backgroundSessions = 0
    /// Runs as tracking begins one.
    var onBegin: () -> Void = {}
    /// Times live updates were asked for.
    private(set) var streams = 0
    private var updates: AsyncThrowingStream<LocationStreamEngine.Update, any Error>.Continuation?
    /// Fixes sent before tracking listens, which CoreLocation keeps for it.
    private var waiting: [LocationStreamEngine.Update] = []

    var host: LocationStreamEngine.Host {
        LocationStreamEngine.Host(
            authorization: { _ in self.authorization },
            requestAuthorization: { _ in self.permissionRequests += 1 },
            beginBackgroundSession: {
                self.onBegin()
                self.backgroundSessions += 1
                return { self.backgroundSessions -= 1 }
            },
            liveUpdates: { _ in
                self.streams += 1
                let (stream, continuation) = AsyncThrowingStream<LocationStreamEngine.Update, any Error>.makeStream()
                self.updates = continuation
                self.waiting.forEach { continuation.yield($0) }
                self.waiting = []
                return stream
            })
    }

    func send(latitude: Double, speed: Double = 1.4, at date: Date = Date()) {
        let fix = CLLocation(coordinate: CLLocationCoordinate2D(latitude: latitude, longitude: TrackingApp.longitude),
                             altitude: 40, horizontalAccuracy: 6, verticalAccuracy: 3, course: 0, speed: speed,
                             timestamp: date)
        let update = LocationStreamEngine.Update(fix: fix, isStationary: false)
        if let updates { updates.yield(update) } else { waiting.append(update) }
    }
}
