import XCTest
@testable import BasicEventProducer

/// PRD §4.1 / §15: TripManager lifecycle — start, end, persistence, lookup.
@MainActor
final class TripManagerTests: XCTestCase {
    private var suiteName: String!
    private var defaults: UserDefaults!

    override func setUp() async throws {
        suiteName = "TripManagerTests-\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suiteName)
    }

    override func tearDown() async throws {
        defaults.removePersistentDomain(forName: suiteName)
    }

    func testStartsIdle() {
        let manager = TripManager(defaults: defaults)
        XCTAssertNil(manager.activeTrip)
        XCTAssertFalse(manager.hasActiveTrip)
        XCTAssertTrue(manager.pastTrips.isEmpty)
    }

    func testStartTripActivates() {
        let manager = TripManager(defaults: defaults)
        let started = Date(timeIntervalSince1970: 1_000)
        let trip = manager.startTrip(named: "SF · Jul 2026", publishWhileLive: true, at: started)

        XCTAssertEqual(manager.activeTrip, trip)
        XCTAssertEqual(trip.name, "SF · Jul 2026")
        XCTAssertEqual(trip.startedAt, started)
        XCTAssertNil(trip.endedAt)
        XCTAssertEqual(manager.name(for: trip.id), "SF · Jul 2026")
    }

    func testEndTripMovesToRegistry() {
        let manager = TripManager(defaults: defaults)
        let trip = manager.startTrip(named: "SF · Jul 2026", publishWhileLive: true)
        let endedAt = Date(timeIntervalSince1970: 2_000)
        let ended = manager.endTrip(at: endedAt)

        XCTAssertNil(manager.activeTrip)
        XCTAssertEqual(ended?.id, trip.id)
        XCTAssertEqual(ended?.endedAt, endedAt)
        XCTAssertEqual(manager.pastTrips.count, 1)
        // Past trips still resolve for Outbox section titles.
        XCTAssertEqual(manager.name(for: trip.id), "SF · Jul 2026")
    }

    func testEndWithoutActiveTripIsNoOp() {
        let manager = TripManager(defaults: defaults)
        XCTAssertNil(manager.endTrip())
        XCTAssertTrue(manager.pastTrips.isEmpty)
    }

    func testStartingWhileActiveEndsThePreviousTrip() {
        let manager = TripManager(defaults: defaults)
        let first = manager.startTrip(named: "First", publishWhileLive: true)
        let second = manager.startTrip(named: "Second", publishWhileLive: true)

        XCTAssertEqual(manager.activeTrip?.id, second.id)
        XCTAssertEqual(manager.pastTrips.map(\.id), [first.id])
        XCTAssertNotNil(manager.pastTrips.first?.endedAt)
    }

    func testStatePersistsAcrossInstances() {
        let first = TripManager(defaults: defaults)
        let trip = first.startTrip(named: "Persisted", publishWhileLive: true)

        let reloaded = TripManager(defaults: defaults)
        XCTAssertEqual(reloaded.activeTrip?.id, trip.id)
        XCTAssertEqual(reloaded.activeTrip?.name, "Persisted")

        reloaded.endTrip()
        let third = TripManager(defaults: defaults)
        XCTAssertNil(third.activeTrip)
        XCTAssertEqual(third.pastTrips.map(\.id), [trip.id])
    }

    func testTripWithIdFindsTheActiveAndPastTrips() {
        let manager = TripManager(defaults: defaults)
        let past = manager.startTrip(named: "Kyoto", publishWhileLive: true, at: Date(timeIntervalSince1970: 1_000))
        manager.endTrip(at: Date(timeIntervalSince1970: 2_000))
        let active = manager.startTrip(named: "Osaka", publishWhileLive: true, at: Date(timeIntervalSince1970: 3_000))

        XCTAssertEqual(manager.trip(withId: active.id), active)
        XCTAssertEqual(manager.trip(withId: past.id)?.name, "Kyoto")
        XCTAssertEqual(manager.trip(withId: past.id)?.endedAt, Date(timeIntervalSince1970: 2_000))
        XCTAssertNil(manager.trip(withId: UUID()), "a trip this phone does not know")
    }

    func testDefaultNameUsesLocalityWithTripFallback() {
        let date = Date(timeIntervalSince1970: 1_782_000_000)   // mid-2026
        let named = TripManager.defaultName(locality: "San Francisco", date: date)
        XCTAssertTrue(named.hasPrefix("San Francisco · "))
        let fallback = TripManager.defaultName(locality: nil, date: date)
        XCTAssertTrue(fallback.hasPrefix("Trip · "))
        XCTAssertEqual(named.components(separatedBy: " · ").last,
                       fallback.components(separatedBy: " · ").last)
    }

    // MARK: Trips deleted on another device

    func testMarkingTheActiveTripDeletedEndsIt() {
        let manager = TripManager(defaults: defaults)
        let trip = manager.startTrip(named: "Kyoto", publishWhileLive: true, at: Date(timeIntervalSince1970: 1_000))
        manager.pauseTrip(trackingWasOn: true, at: Date(timeIntervalSince1970: 1_500))

        let ended = manager.markDeleted(trip.id, at: Date(timeIntervalSince1970: 2_000))

        XCTAssertEqual(ended?.id, trip.id)
        XCTAssertEqual(ended?.endedAt, Date(timeIntervalSince1970: 2_000))
        XCTAssertNil(ended?.pausedAt)
        XCTAssertNil(manager.activeTrip)
        XCTAssertEqual(manager.pastTrips.map(\.id), [trip.id])
        XCTAssertTrue(manager.isDeleted(trip.id))
        XCTAssertEqual(manager.name(for: trip.id), "Kyoto", "the Outbox still names it")

        let relaunched = TripManager(defaults: defaults)
        XCTAssertNil(relaunched.activeTrip)
        XCTAssertTrue(relaunched.isDeleted(trip.id))
    }

    func testMarkingAnotherTripDeletedEndsNothing() {
        let manager = TripManager(defaults: defaults)
        let past = manager.startTrip(named: "Kyoto", publishWhileLive: true)
        manager.endTrip()
        let active = manager.startTrip(named: "Osaka", publishWhileLive: true)
        let unknown = UUID()

        XCTAssertNil(manager.markDeleted(past.id))
        XCTAssertNil(manager.markDeleted(unknown), "a trip id from events this registry never held")

        XCTAssertEqual(manager.activeTrip?.id, active.id)
        XCTAssertEqual(manager.deletedTripIDs, [past.id, unknown])
        XCTAssertFalse(manager.isDeleted(active.id))
        XCTAssertFalse(manager.isDeleted(nil))

        let relaunched = TripManager(defaults: defaults)
        XCTAssertEqual(relaunched.deletedTripIDs, [past.id, unknown], "the marks outlive a relaunch")
        XCTAssertEqual(relaunched.activeTrip?.id, active.id)
    }

    /// A library item from a deleted trip's dates joins that trip, so it stays
    /// on the phone with the trip's other events.
    func testADateInADeletedTripStillBelongsToIt() {
        let manager = TripManager(defaults: defaults)
        let trip = manager.startTrip(named: "Kyoto", publishWhileLive: true, at: Date(timeIntervalSince1970: 1_000))
        manager.endTrip(at: Date(timeIntervalSince1970: 3_000))

        manager.markDeleted(trip.id)
        XCTAssertEqual(manager.trip(on: Date(timeIntervalSince1970: 2_000))?.id, trip.id)
        XCTAssertNil(manager.trip(on: Date(timeIntervalSince1970: 4_000)))
    }
}
