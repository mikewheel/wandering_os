import XCTest
@testable import BasicEventProducer

/// What a library photo or video is saved with.
@MainActor
final class LibraryCapturePlanTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 100_000)
    private let tower = MediaOrigin.Place(latitude: 35.6586, longitude: 139.7454, altitude: 40)
    private var trips: TripManager!

    override func setUp() async throws {
        trips = TripManager(defaults: UserDefaults(suiteName: "LibraryCapturePlanTests-\(UUID().uuidString)")!)
    }

    /// `unconfirmed` lists the zones the server may not have; nil means all of them.
    private func plan(_ origin: MediaOrigin, of item: LibraryCapturePlan.Item = .media, includeLocation: Bool = true,
                      zones: [PrivacyZone] = [], unconfirmed: Set<String>? = nil,
                      openedDuring: UUID? = nil) -> LibraryCapturePlan {
        let filter = unconfirmed.map { ZoneFilter(zones: zones, unconfirmed: $0) } ?? ZoneFilter(zones: zones)
        return LibraryCapturePlan(origin: origin, item: item, includeLocation: includeLocation,
                                  filter: filter, trips: trips, openedDuring: openedDuring,
                                  now: now, timeZone: TimeZone(secondsFromGMT: -4 * 3600)!)
    }

    func testUsesTheItemsDateOffsetAndPlace() {
        let taken = now.addingTimeInterval(-50_000)
        let result = plan(MediaOrigin(takenAt: taken, tzOffsetMin: 540, place: tower))
        XCTAssertEqual(result.createdAt, taken)
        XCTAssertEqual(result.tzOffsetMin, 540)
        XCTAssertTrue(result.hasOwnDate)
        XCTAssertEqual(result.place, .recorded(tower))
        XCTAssertEqual(result.locationMetadata, ["latitude": .double(35.6586), "longitude": .double(139.7454),
                                                 "altitude": .double(40)])
    }

    func testAnItemWithoutMetadataGetsTheCurrentTimeAndNoPlace() {
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-10))
        let result = plan(MediaOrigin())
        XCTAssertEqual(result.createdAt, now)
        XCTAssertEqual(result.tzOffsetMin, -240)
        XCTAssertFalse(result.hasOwnDate)
        XCTAssertEqual(result.place, .missing)
        XCTAssertEqual(result.locationMetadata, [:])
        XCTAssertEqual(result.trip?.id, trip.id)
    }

    func testTheTripFollowsTheItemsDate() {
        let past = trips.startTrip(named: "Past", publishWhileLive: true, at: Date(timeIntervalSince1970: 1_000))
        trips.endTrip(at: Date(timeIntervalSince1970: 2_000))
        let active = trips.startTrip(named: "Active", publishWhileLive: true, at: Date(timeIntervalSince1970: 50_000))
        func trip(at seconds: TimeInterval) -> UUID? {
            plan(MediaOrigin(takenAt: Date(timeIntervalSince1970: seconds), tzOffsetMin: 0)).trip?.id
        }
        XCTAssertEqual(trip(at: 60_000), active.id)
        XCTAssertEqual(trip(at: 1_500), past.id)
        XCTAssertNil(trip(at: 30_000))
    }

    /// An item from the dates of a trip deleted on another device joins that
    /// trip, whose events stay on the phone. Without a trip it would go out
    /// and show among the homepage's strays.
    func testAnItemFromADeletedTripsDatesJoinsThatTrip() {
        let deleted = trips.startTrip(named: "Kyoto", publishWhileLive: true, at: Date(timeIntervalSince1970: 1_000))
        trips.endTrip(at: Date(timeIntervalSince1970: 2_000))
        let kept = trips.startTrip(named: "Osaka", publishWhileLive: true, at: Date(timeIntervalSince1970: 3_000))
        trips.endTrip(at: Date(timeIntervalSince1970: 4_000))
        trips.markDeleted(deleted.id)
        func planned(at seconds: TimeInterval) -> LibraryCapturePlan {
            plan(MediaOrigin(takenAt: Date(timeIntervalSince1970: seconds), tzOffsetMin: 0))
        }

        XCTAssertEqual(planned(at: 1_500).trip?.id, deleted.id)
        XCTAssertEqual(planned(at: 1_500).tripMark, .confirmed)
        XCTAssertEqual(planned(at: 3_500).trip?.id, kept.id)
        XCTAssertNil(planned(at: 3_500).tripMark)
        XCTAssertNil(planned(at: 5_000).tripMark, "no trip")
    }

    /// An item saved while the trip's deletion waits goes out if the trip
    /// comes back.
    func testTheScreenSaysWhetherTheItemIsSent() {
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: Date(timeIntervalSince1970: 1_000))
        let id = trips.endTrip(at: Date(timeIntervalSince1970: 2_000))!.id
        func screen() -> LibraryCapturePlan {
            plan(MediaOrigin(takenAt: Date(timeIntervalSince1970: 1_500), tzOffsetMin: 0))
        }
        let source = "The date and place come from the photo or video. The trip is the one under way on that date."
        XCTAssertEqual(screen().tripText, "Kyoto")
        XCTAssertEqual(screen().footerText, source)

        trips.waitingDeletions = [id]
        XCTAssertEqual(screen().tripText, "Kyoto (being deleted)")
        XCTAssertEqual(screen().footerText,
                       source + " It is being deleted, so the item stays on this phone and is sent only if the trip comes back.")

        trips.markDeleted(id)
        XCTAssertEqual(screen().tripText, "Kyoto (deleted)")
        XCTAssertEqual(screen().footerText, source + " It was deleted, so the item stays on this phone and is not sent.")

        XCTAssertEqual(plan(MediaOrigin(takenAt: Date(timeIntervalSince1970: 5_000), tzOffsetMin: 0)).tripText, "No trip")
    }

    func testTheScreenSaysWhereTheValuesOfAMemoComeFrom() {
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true, at: Date(timeIntervalSince1970: 1_000))
        let memo = MediaOrigin(takenAt: Date(timeIntervalSince1970: 1_500), tzOffsetMin: 0)
        let source = "The date and place are those of the recording. The trip is the one that was under way."
        XCTAssertEqual(plan(memo, of: .memo).footerText, source)
        XCTAssertEqual(plan(memo, of: .memo).missingPlaceText, "Unknown")
        XCTAssertEqual(plan(memo).missingPlaceText, "None in the file")

        trips.markDeleted(trip.id)
        XCTAssertEqual(plan(memo, of: .memo).footerText,
                       source + " It was deleted, so the item stays on this phone and is not sent.")
    }

    /// The current time stands in for its date, as for a camera capture, so it
    /// also stays with a trip deleted while the screen was open.
    func testAnItemWithoutADateStaysWithTheTripDeletedMeanwhile() {
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true, at: now.addingTimeInterval(-10))
        trips.markDeleted(trip.id, at: now.addingTimeInterval(-5))

        let late = plan(MediaOrigin(), openedDuring: trip.id)
        XCTAssertEqual(late.trip?.id, trip.id)
        XCTAssertEqual(late.tripMark, .confirmed)
        XCTAssertNil(plan(MediaOrigin()).trip, "opened with no trip")
        XCTAssertNil(plan(MediaOrigin(takenAt: now, tzOffsetMin: 0), openedDuring: trip.id).trip,
                     "a date of its own decides")
    }

    func testPrivacyZonesAndTheSwitchWithholdThePlace() {
        let origin = MediaOrigin(takenAt: now, tzOffsetMin: 540, place: tower)
        let zone = PrivacyZone(name: "Hotel", lat: 35.6586, lon: 139.7454, kind: .lodging)

        let inside = plan(origin, zones: [zone])
        XCTAssertEqual(inside.place, .privacyZone)
        XCTAssertEqual(inside.locationMetadata, [:])
        XCTAssertTrue(inside.mustRemovePlaceFromFile)

        let off = plan(origin, includeLocation: false)
        XCTAssertEqual(off.place, .switchedOff)
        XCTAssertTrue(off.mustRemovePlaceFromFile)

        var masked = zone
        masked.maskTo = .init(lat: 35, lon: 139)
        let decoy = plan(origin, zones: [masked], unconfirmed: [])
        XCTAssertEqual(decoy.place, .recorded(tower), "the server moves it to the decoy")
        XCTAssertFalse(decoy.mustRemovePlaceFromFile)
        XCTAssertEqual(plan(origin, zones: [masked]).place, .privacyZone,
                       "until the server has confirmed the zone")

        XCTAssertFalse(plan(MediaOrigin(), includeLocation: false).mustRemovePlaceFromFile)

        let missingZones = LibraryCapturePlan(origin: origin, includeLocation: true,
                                              filter: ZoneFilter(zones: [], unconfirmed: [], isComplete: false),
                                              trips: trips, openedDuring: nil, now: now)
        XCTAssertEqual(missingZones.place, .privacyZone)
        XCTAssertEqual(missingZones.locationMetadata, [:])
        XCTAssertTrue(missingZones.mustRemovePlaceFromFile)
    }

    func testTheStoreRecordsThePlannedTripAndOffset() throws {
        let fixture = try StoreFixture()
        fixture.trips.startTrip(named: "Active", publishWhileLive: true)
        let event = fixture.store.create(type: .photo, createdAt: now, tzOffsetMin: 540, trip: .fixed(nil))
        XCTAssertEqual(event.createdAt, now)
        XCTAssertEqual(event.tzOffsetMin, 540)
        XCTAssertNil(event.tripId)
    }
}
