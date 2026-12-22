import XCTest
@testable import BasicEventProducer

/// Pausing, resuming and renaming trips, and which trip a date falls in.
@MainActor
final class TripPauseTests: XCTestCase {
    private var suiteName: String!
    private var defaults: UserDefaults!

    override func setUp() async throws {
        suiteName = "TripPauseTests-\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suiteName)
    }

    override func tearDown() async throws {
        defaults.removePersistentDomain(forName: suiteName)
    }

    private func date(_ seconds: TimeInterval) -> Date { Date(timeIntervalSince1970: seconds) }

    // MARK: Pause and resume

    func testPauseRemembersThatTrackingWasOn() {
        let trips = TripManager(defaults: defaults)
        trips.startTrip(named: "Kyoto", at: date(1_000))

        XCTAssertTrue(trips.pauseTrip(trackingWasOn: true, at: date(2_000)))
        XCTAssertTrue(trips.isPaused)
        XCTAssertEqual(trips.activeTrip?.pausedAt, date(2_000))

        XCTAssertEqual(trips.resumeTrip(), .resumed(restartTracking: true))
        XCTAssertFalse(trips.isPaused)
        XCTAssertNil(trips.activeTrip?.resumeTracking)
    }

    func testResumeLeavesTrackingOffWhenItWasOff() {
        let trips = TripManager(defaults: defaults)
        trips.startTrip(named: "Kyoto")
        trips.pauseTrip(trackingWasOn: false)
        XCTAssertEqual(trips.resumeTrip(), .resumed(restartTracking: false))
    }

    func testPauseAndResumeDoNothingOutOfTurn() {
        let trips = TripManager(defaults: defaults)
        XCTAssertFalse(trips.pauseTrip(trackingWasOn: true), "no active trip")
        XCTAssertEqual(trips.resumeTrip(), .notPaused)

        trips.startTrip(named: "Kyoto")
        XCTAssertEqual(trips.resumeTrip(), .notPaused)
        trips.pauseTrip(trackingWasOn: true, at: date(2_000))
        XCTAssertFalse(trips.pauseTrip(trackingWasOn: false, at: date(3_000)), "already paused")
        XCTAssertEqual(trips.activeTrip?.pausedAt, date(2_000))
        XCTAssertEqual(trips.resumeTrip(), .resumed(restartTracking: true))
    }

    func testPauseSurvivesRelaunch() {
        let first = TripManager(defaults: defaults)
        first.startTrip(named: "Kyoto")
        first.pauseTrip(trackingWasOn: true)

        let relaunched = TripManager(defaults: defaults)
        XCTAssertTrue(relaunched.isPaused)
        XCTAssertEqual(relaunched.resumeTrip(), .resumed(restartTracking: true))
    }

    func testEndingAPausedTripLeavesNothingPaused() {
        let trips = TripManager(defaults: defaults)
        trips.startTrip(named: "Kyoto")
        trips.pauseTrip(trackingWasOn: true)
        let ended = trips.endTrip()

        XCTAssertFalse(trips.isPaused)
        XCTAssertEqual(trips.resumeTrip(), .notPaused)
        XCTAssertNil(ended?.pausedAt)
        XCTAssertNil(ended?.resumeTracking)

        trips.startTrip(named: "Osaka")
        XCTAssertFalse(trips.isPaused)
    }

    func testTripsStoredBeforePauseExistedStillDecode() throws {
        let id = "22222222-2222-2222-2222-222222222222"
        defaults.set(Data(#"{"id":"\#(id)","name":"Old trip","startedAt":1000}"#.utf8),
                     forKey: "trips.active")
        defaults.set(Data(#"[{"id":"\#(id)","name":"Older trip","startedAt":10,"endedAt":20}]"#.utf8),
                     forKey: "trips.past")

        let trips = TripManager(defaults: defaults)
        XCTAssertEqual(trips.activeTrip?.name, "Old trip")
        XCTAssertFalse(trips.isPaused)
        XCTAssertEqual(trips.pastTrips.map(\.name), ["Older trip"])
        XCTAssertNil(trips.activeTrip?.endedPauses)
        XCTAssertEqual(trips.activeTrip?.wasPaused(at: date(2_000)), false)
    }

    // MARK: Pause history

    func testAPauseInProgressCoversEverythingFromItsStart() throws {
        let trips = TripManager(defaults: defaults)
        trips.startTrip(named: "Kyoto", at: date(1_000))
        trips.pauseTrip(trackingWasOn: true, at: date(2_000))

        let trip = try XCTUnwrap(trips.activeTrip)
        XCTAssertFalse(trip.wasPaused(at: date(1_999)))
        XCTAssertTrue(trip.wasPaused(at: date(2_000)))
        XCTAssertTrue(trip.wasPaused(at: date(90_000)))
    }

    func testResumingKeepsThePauseThatEnded() throws {
        let trips = TripManager(defaults: defaults)
        trips.startTrip(named: "Kyoto", at: date(1_000))
        trips.pauseTrip(trackingWasOn: true, at: date(2_000))
        trips.resumeTrip(at: date(3_000))

        let trip = try XCTUnwrap(trips.activeTrip)
        XCTAssertEqual(trip.endedPauses, [DateInterval(start: date(2_000), end: date(3_000))])
        XCTAssertFalse(trip.wasPaused(at: date(1_500)))
        XCTAssertTrue(trip.wasPaused(at: date(2_500)))
        XCTAssertFalse(trip.wasPaused(at: date(3_500)))
    }

    func testEndingATripKeepsItsPausesAndClosesTheOpenOne() throws {
        let trips = TripManager(defaults: defaults)
        trips.startTrip(named: "Kyoto", at: date(1_000))
        trips.pauseTrip(trackingWasOn: true, at: date(2_000))
        trips.resumeTrip(at: date(3_000))
        trips.pauseTrip(trackingWasOn: false, at: date(4_000))
        let ended = try XCTUnwrap(trips.endTrip(at: date(5_000)))

        XCTAssertEqual(ended.endedPauses, [DateInterval(start: date(2_000), end: date(3_000)),
                                           DateInterval(start: date(4_000), end: date(5_000))])
        XCTAssertTrue(ended.wasPaused(at: date(4_500)))
        XCTAssertFalse(ended.wasPaused(at: date(3_500)))
        XCTAssertEqual(TripManager(defaults: defaults).pastTrips.first?.endedPauses, ended.endedPauses,
                       "the pauses survive a relaunch")
    }

    func testAResumeStampedBeforeItsPauseLeavesAnEmptyPause() {
        // The clock can step back between the two taps.
        let trips = TripManager(defaults: defaults)
        trips.startTrip(named: "Kyoto", at: date(1_000))
        trips.pauseTrip(trackingWasOn: true, at: date(2_000))
        trips.resumeTrip(at: date(1_500))
        XCTAssertEqual(trips.activeTrip?.endedPauses, [DateInterval(start: date(2_000), duration: 0)])
    }

    // MARK: Renaming

    func testRenameReachesActiveAndPastTrips() {
        let trips = TripManager(defaults: defaults)
        let past = trips.startTrip(named: "First")
        let active = trips.startTrip(named: "Second")

        trips.renameTrip(past.id, to: "Kyoto")
        trips.renameTrip(active.id, to: "Osaka")
        trips.renameTrip(active.id, to: "   ")

        let relaunched = TripManager(defaults: defaults)
        XCTAssertEqual(relaunched.name(for: past.id), "Kyoto")
        XCTAssertEqual(relaunched.name(for: active.id), "Osaka")
    }

    // MARK: Trip for a date

    func testTripOnADate() {
        let trips = TripManager(defaults: defaults)
        let past = trips.startTrip(named: "Past", at: date(1_000))
        trips.endTrip(at: date(2_000))
        let active = trips.startTrip(named: "Active", at: date(5_000))

        XCTAssertEqual(trips.trip(on: date(5_000))?.id, active.id, "the start belongs to the trip")
        XCTAssertEqual(trips.trip(on: date(9_000))?.id, active.id)
        XCTAssertEqual(trips.trip(on: date(1_000))?.id, past.id)
        XCTAssertEqual(trips.trip(on: date(2_000))?.id, past.id, "so does the end")
        XCTAssertNil(trips.trip(on: date(3_000)), "between trips")
        XCTAssertNil(trips.trip(on: date(500)), "before any trip")
    }

    func testDateAfterThePastTripEndedHasNoTrip() {
        let trips = TripManager(defaults: defaults)
        trips.startTrip(named: "Past", at: date(1_000))
        trips.endTrip(at: date(2_000))
        XCTAssertNil(trips.trip(on: date(2_001)))
    }
}
