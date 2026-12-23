import XCTest
@testable import BasicEventProducer

/// Which trip a workout joins, or why it stays on the phone.
@MainActor
final class WorkoutImportPlanTests: XCTestCase {
    private var trips: TripManager!
    private var stored: Set<UUID> = []
    /// When the import was switched on.
    private let since = Date(timeIntervalSince1970: 0)

    override func setUp() async throws {
        trips = TripManager(defaults: UserDefaults(suiteName: "WorkoutImportPlanTests-\(UUID().uuidString)")!)
    }

    private func date(_ seconds: TimeInterval) -> Date { Date(timeIntervalSince1970: seconds) }

    private func workout(at start: TimeInterval, lasting duration: TimeInterval = 1_800,
                         from device: String? = "Watch7,1") -> WorkoutSample {
        WorkoutSample(uuid: UUID(), activity: .run, start: date(start), end: date(start + duration),
                      activeSeconds: duration, sourceProductType: device)
    }

    private func plan(_ sample: WorkoutSample, since: Date? = nil, off: [DateInterval] = []) -> WorkoutImportPlan {
        WorkoutImportPlan(sample, since: since ?? self.since, offPeriods: off, trips: trips,
                          isStored: { [stored] in stored.contains($0) })
    }

    func testAWorkoutInsideTheActiveTripJoinsIt() {
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true, at: date(10_000))
        XCTAssertEqual(plan(workout(at: 12_000)), .add(to: trip))
    }

    func testAPausedTripStillTakesTheWorkout() throws {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: date(10_000))
        trips.pauseTrip(trackingWasOn: true, at: date(11_000))
        XCTAssertEqual(plan(workout(at: 12_000)), .add(to: try XCTUnwrap(trips.activeTrip)))
    }

    func testAWorkoutInsideAPastTripJoinsThatTrip() throws {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: date(1_000))
        let past = try XCTUnwrap(trips.endTrip(at: date(5_000)))
        trips.startTrip(named: "Osaka", publishWhileLive: true, at: date(10_000))
        XCTAssertEqual(plan(workout(at: 2_000)), .add(to: past))
    }

    func testAWorkoutThatStartedBeforeTheTripIsSkipped() {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: date(10_000))
        XCTAssertEqual(plan(workout(at: 9_000)), .skip(.outsideTrip), "even though it ends inside the trip")
    }

    func testAWorkoutOutsideEveryTripIsSkipped() {
        XCTAssertEqual(plan(workout(at: 12_000)), .skip(.outsideTrip))
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: date(1_000))
        trips.endTrip(at: date(5_000))
        XCTAssertEqual(plan(workout(at: 6_000)), .skip(.outsideTrip), "after the trip ended")
    }

    func testAWorkoutInADeletedTripCountsAsOutsideATrip() throws {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: date(1_000))
        let kyoto = try XCTUnwrap(trips.endTrip(at: date(5_000)))
        let run = workout(at: 2_000)

        trips.waitingDeletions = [kyoto.id]
        XCTAssertEqual(plan(run), .skip(.outsideTrip), "its deletion waits on the phone")
        trips.waitingDeletions = []
        XCTAssertEqual(plan(run), .add(to: kyoto), "the deletion was discarded or refused")
        trips.markDeleted(kyoto.id)
        XCTAssertEqual(plan(run), .skip(.outsideTrip), "the server has deleted it")
    }

    func testOnlyAppleWatchWorkoutsCount() {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: date(10_000))
        XCTAssertEqual(plan(workout(at: 12_000, from: "iPhone18,1")), .skip(.notFromWatch))
        XCTAssertEqual(plan(workout(at: 12_000, from: nil)), .skip(.notFromWatch))
        XCTAssertNotEqual(plan(workout(at: 12_000, from: "watch2,4")), .skip(.notFromWatch))
    }

    func testAWorkoutAlreadyStoredIsSkipped() {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: date(10_000))
        let run = workout(at: 12_000)
        stored = [WorkoutIdentity.eventId(forWorkout: run.uuid)]
        XCTAssertEqual(plan(run), .skip(.alreadyStored))
    }

    func testAWorkoutFromBeforeTheImportWasSwitchedOnIsSkipped() {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: date(10_000))
        XCTAssertEqual(plan(workout(at: 12_000), since: date(13_000)), .skip(.beforeImportStart))
        XCTAssertNotEqual(plan(workout(at: 13_000), since: date(13_000)), .skip(.beforeImportStart))
    }

    func testAWorkoutThatStartedWhileTheImportWasOffIsSkipped() {
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true, at: date(10_000))
        let off = [DateInterval(start: date(12_000), end: date(13_000))]
        XCTAssertEqual(plan(workout(at: 12_000), off: off), .skip(.whileImportOff))
        XCTAssertEqual(plan(workout(at: 12_999), off: off), .skip(.whileImportOff))
        XCTAssertEqual(plan(workout(at: 13_000), off: off), .add(to: trip), "on again from that moment")
    }

    func testAWorkoutInProgressWhenTheImportWentOffIsSkipped() {
        // Times of day on January 1, 1970: the import is off from 10:20 to 10:30.
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true, at: date(30_000))
        let off = [DateInterval(start: date(37_200), end: date(37_800))]
        XCTAssertEqual(plan(workout(at: 36_000, lasting: 2_700), off: off), .skip(.whileImportOff),
                       "from 10:00 to 10:45")
        XCTAssertEqual(plan(workout(at: 36_000, lasting: 1_200), off: off), .skip(.whileImportOff),
                       "ended as the import went off")
        XCTAssertEqual(plan(workout(at: 36_000, lasting: 1_140), off: off), .add(to: trip), "ended at 10:19")
    }
}
