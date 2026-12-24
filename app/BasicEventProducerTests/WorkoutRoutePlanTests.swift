import CoreLocation
import XCTest
@testable import BasicEventProducer

/// Which points of a workout's route become fixes of its trip, and the ids,
/// session and metadata those fixes carry. One test per filter.
@MainActor
final class WorkoutRoutePlanTests: XCTestCase {
    private var suiteName: String!
    private var defaults: UserDefaults!
    private var trips: TripManager!
    private var trip: TripRecord!
    /// The workout's start; the route's points are counted in seconds from it.
    private let t0: TimeInterval = 1_783_173_000
    private let origin = CLLocationCoordinate2D(latitude: 35.0116, longitude: 135.7681)
    private var sample: WorkoutSample!

    override func setUp() async throws {
        suiteName = "WorkoutRoutePlanTests-\(UUID().uuidString)"
        defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        trips = TripManager(defaults: defaults)
        trip = trips.startTrip(named: "Kyoto", publishWhileLive: true, at: date(-3_600))
        sample = WorkoutSample(uuid: try XCTUnwrap(UUID(uuidString: "7f3a9c1e-2b4d-4f6a-9c1e-2b4d4f6a9c1e")),
                               activity: .run, start: date(0), end: date(3_000), activeSeconds: 3_000,
                               timeZoneIdentifier: "Asia/Tokyo", sourceProductType: "Watch7,1")
    }

    override func tearDown() async throws {
        defaults.removePersistentDomain(forName: suiteName)
    }

    private func date(_ seconds: TimeInterval) -> Date { Date(timeIntervalSince1970: t0 + seconds) }

    /// A point `meters` north of the origin, `seconds` after the workout's start.
    private func point(_ seconds: TimeInterval, north meters: Double = 0, latitude: Double? = nil,
                       accuracy: Double = 5) -> CLLocation {
        CLLocation(coordinate: CLLocationCoordinate2D(latitude: latitude ?? origin.latitude + meters / 111_195,
                                                      longitude: origin.longitude),
                   altitude: 40, horizontalAccuracy: accuracy, verticalAccuracy: 4,
                   course: 90, speed: 3, timestamp: date(seconds))
    }

    /// `count` points heading north, `meters` apart and `every` seconds apart.
    private func walk(_ count: Int, every seconds: TimeInterval = 10, meters: Double = 100) -> [CLLocation] {
        (0..<count).map { point(Double($0) * seconds, north: Double($0) * meters) }
    }

    private func plan(_ route: [CLLocation], zones: ZoneFilter = ZoneFilter(zones: []),
                      phoneFixes: [TimeInterval] = [], markedPauses: [DateInterval] = [],
                      removedPhoneTrack: [DateInterval] = []) -> WorkoutRoutePlan {
        WorkoutRoutePlan(route: route, of: sample, tripId: trip.id, trips: trips, zones: zones,
                         phoneFixTimes: phoneFixes.map(date), markedPauses: markedPauses,
                         removedPhoneTrack: removedPhoneTrack, phoneTimeZone: TimeZone(identifier: "UTC")!)
    }

    /// Seconds after the start of each fix kept.
    private func kept(_ plan: WorkoutRoutePlan) -> [TimeInterval] {
        plan.fixes.map { $0.createdAt.timeIntervalSince1970 - t0 }
    }

    // MARK: The fixes

    func testEachPointKeptBecomesAFixWithADerivedIdInTheRoutesSession() throws {
        let route = walk(3)
        let plan = plan(route.reversed())

        XCTAssertEqual(plan.sessionId.uuidString.lowercased(), "d3af6d44-4dcf-89e3-a613-956093655dfc")
        XCTAssertEqual(kept(plan), [0, 10, 20], "oldest first, whatever order the points came in")
        let first = try XCTUnwrap(plan.fixes.first)
        XCTAssertEqual(first.id.uuidString.lowercased(), "49baaff3-9dcf-8c97-b3f0-6c246bd84295")
        XCTAssertEqual(plan.fixes.map(\.id), route.map { WorkoutIdentity.fixId(forWorkout: sample.uuid, at: $0.timestamp) })
        XCTAssertEqual(first.tzOffsetMin, 540, "in the zone the workout was recorded in")

        var metadata = LocationService.metadata(for: route[0])
        metadata["source"] = .string("apple_watch")
        XCTAssertEqual(first.metadata, metadata)
    }

    // MARK: The filters

    func testPointsAfterTheTripEndedAreDropped() {
        // The trip ends 25 s into the workout, and the next trip starts 15 s later.
        trips.endTrip(at: date(25))
        trips.startTrip(named: "Osaka", publishWhileLive: true, at: date(40))

        XCTAssertEqual(kept(plan(walk(6))), [0, 10, 20], "between the trips and in the next one")
    }

    func testPointsBeforeTheTripStartedAreDropped() {
        trip = trips.startTrip(named: "Osaka", publishWhileLive: true, at: date(15))
        XCTAssertEqual(kept(plan(walk(4))), [20, 30], "the earlier points fall in the trip before")
    }

    func testPointsRecordedWhileTheTripWasPausedAreDropped() {
        trips.pauseTrip(trackingWasOn: true, at: date(20))
        trips.resumeTrip(at: date(40))
        trips.pauseTrip(trackingWasOn: true, at: date(60))

        XCTAssertEqual(kept(plan(walk(8))), [0, 10, 50],
                       "an ended pause, its ends included, and the pause in progress")
    }

    func testPointsInAPauseOnlyThePhonesMarkersRecordAreDropped() {
        // A pause that ended before the trip record kept its pauses.
        let marked = [DateInterval(start: date(20), end: date(40))]
        XCTAssertEqual(kept(plan(walk(6), markedPauses: marked)), [0, 10, 50])
    }

    func testPointsInAPrivacyZoneAreDroppedByTheRulePhoneFixesFollow() {
        let route = walk(5)
        let home = PrivacyZone(name: "Home", lat: route[2].coordinate.latitude, lon: origin.longitude,
                               radiusM: 30, kind: .home)
        XCTAssertEqual(kept(plan(route, zones: ZoneFilter(zones: [home]))), [0, 10, 30, 40])

        var lodging = home
        lodging.maskTo = PrivacyZone.MaskPoint(lat: 35.0, lon: 135.7, name: "Kyoto Station")
        XCTAssertEqual(kept(plan(route, zones: ZoneFilter(zones: [lodging]))), [0, 10, 30, 40],
                       "a zone with a decoy drops until the server has confirmed it")
        XCTAssertEqual(kept(plan(route, zones: ZoneFilter(zones: [lodging], unconfirmed: []))), [0, 10, 20, 30, 40],
                       "once it has, the point uploads and the server moves it to the decoy")
    }

    func testPointsWithoutAValidPositionAreDropped() {
        let route = [point(0), point(10, north: 100, accuracy: -1), point(20, latitude: 91), point(30, north: 300)]
        XCTAssertEqual(kept(plan(route)), [0, 30])
    }

    func testPointsWithinAMinuteOfAPhoneFixAreDropped() {
        let route = walk(20)
        XCTAssertEqual(kept(plan(route, phoneFixes: [100])), [0, 10, 20, 30, 170, 180, 190],
                       "60 s on either side, both ends included")
        XCTAssertEqual(kept(plan(route, phoneFixes: [-61, 251])).count, 20)
    }

    func testPointsWithinAMinuteOfAStretchOfThePhonesTrackRemovedFromThePhoneAreDropped() {
        let removed = [DateInterval(start: date(100), end: date(110))]
        XCTAssertEqual(kept(plan(walk(20), removedPhoneTrack: removed)), [0, 10, 20, 30, 180, 190],
                       "60 s on either side, both ends included")
    }

    func testPointsCloserThan50MetersToTheLastPointKeptAreDropped() {
        let route = walk(7, meters: 20)
        XCTAssertEqual(kept(plan(route)), [0, 30, 60], "kept at 0, 60 and 120 m")
    }

    func testALongRouteKeepsAtMost300PointsSpreadOverIt() {
        let route = walk(1_000)
        let times = kept(plan(route))

        XCTAssertEqual(times.count, 300)
        XCTAssertEqual(times.first, 0)
        XCTAssertEqual(times.last, 9_990, "the first and the last point stay")
        let gaps = Set(zip(times, times.dropFirst()).map { $1 - $0 })
        XCTAssertEqual(gaps, [30, 40], "evenly spread")
    }

    func testAnEmptyRouteGivesNoFixes() {
        XCTAssertTrue(plan([]).fixes.isEmpty)
    }
}
