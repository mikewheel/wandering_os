import CoreLocation
import XCTest
@testable import BasicEventProducer

/// The app's location tracking, with a stand-in for CoreLocation: what it
/// records, and what it does without permission.
@MainActor
final class LocationStreamEngineTests: XCTestCase {
    private var app: TrackingApp!

    override func setUp() async throws {
        app = TrackingApp(try StoreFixture())
        app.trips.startTrip(named: "Kyoto")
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

    var trips: TripManager { fixture.trips }

    init(_ fixture: StoreFixture) {
        self.fixture = fixture
        producer = EventProducer(settings: fixture.settings, store: fixture.store,
                                 network: { NetworkStatus(isOnline: false, isExpensive: false) })
        zones = PrivacyZoneStore(settings: fixture.settings, defaults: fixture.defaults)
        engine = LocationStreamEngine(settings: fixture.settings, store: fixture.store, producer: producer,
                                      zones: zones, host: location.host)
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
