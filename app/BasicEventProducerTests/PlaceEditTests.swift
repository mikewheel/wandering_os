import XCTest
@testable import BasicEventProducer

/// A new place for an event: what its metadata becomes, and what the privacy
/// zones do with the spot.
final class PlaceEditTests: XCTestCase {
    /// About 400 m around a flat; the second has a decoy at a station inside it.
    private let home = PrivacyZone(id: "home", name: "Flat", lat: 49.29, lon: -123.133, radiusM: 400, kind: .home)
    private let hotel = PrivacyZone(id: "hotel", name: "Hotel", lat: 35.0116, lon: 135.7681, radiusM: 400,
                                    kind: .lodging,
                                    maskTo: .init(lat: 35.0135, lon: 135.7707, name: "Station"))
    private let fix: [String: JSONValue] = [
        "latitude": 35.003921, "longitude": 135.778442, "horizontalAccuracy": 8.5, "altitude": 41.2,
        "verticalAccuracy": 3.5, "timestamp": "2026-06-21T00:10:00.000Z", "speed": 1.25, "course": 90.5,
        "width": 2048, "device": .object(["model": "iPhone"]),
    ]

    // MARK: Metadata

    func testAMoveReplacesTheCoordinatesAndDropsTheOldFix() {
        let moved = PlaceEdit.metadata(fix, movedTo: .at(latitude: 35.011636, longitude: 135.768029))
        XCTAssertEqual(moved, ["latitude": .double(35.011636), "longitude": .double(135.768029),
                               "width": 2048, "device": .object(["model": "iPhone"])])
    }

    func testARemovalDropsEveryCoordinate() {
        XCTAssertEqual(PlaceEdit.metadata(fix, movedTo: .nowhere), ["width": 2048, "device": .object(["model": "iPhone"])])
    }

    func testTheServersSpellingIsReplacedToo() {
        let canonical: [String: JSONValue] = ["lat": 1.5, "lon": 2.5, "alt": 3.5, "hAcc": 4.5, "width": 2048]
        XCTAssertEqual(PlaceEdit.metadata(canonical, movedTo: .nowhere), ["width": 2048])
    }

    func testAPickedPlaceKeepsSixDecimals() {
        XCTAssertEqual(PlaceEdit.picked(latitude: 35.011_636_49, longitude: -135.768_029_51),
                       .at(latitude: 35.011636, longitude: -135.76803))
    }

    func testCoordinatesAreReadOutWithTheirHemispheres() {
        XCTAssertEqual(PlaceEdit.spoken(latitude: 37.799724, longitude: -122.397651), "37.7997 north, 122.3977 west")
        XCTAssertEqual(PlaceEdit.spoken(latitude: -33.8568, longitude: 151.2153), "33.8568 south, 151.2153 east")
        XCTAssertEqual(PlaceEdit.shown(latitude: 37.799724, longitude: -122.397651), "37.79972, -122.39765")
    }

    // MARK: Privacy zones

    func testOutsideEveryZoneThePlaceIsShownAsPicked() {
        let effect = PlaceEdit.zoneEffect(latitude: 40.0, longitude: -100.0,
                                          filter: ZoneFilter(zones: [home, hotel], unconfirmed: []))
        XCTAssertEqual(effect, .clear)
        XCTAssertTrue(effect.allowsPick)
        XCTAssertNil(effect.message)
    }

    func testAZoneThatHidesLocationsRefuses() {
        let effect = PlaceEdit.zoneEffect(latitude: 49.291, longitude: -123.133,
                                          filter: ZoneFilter(zones: [home, hotel], unconfirmed: []))
        XCTAssertEqual(effect, .hidden)
        XCTAssertFalse(effect.allowsPick)
        XCTAssertEqual(effect.message, "This spot is inside a privacy zone that hides locations.")
    }

    func testAZoneWithADecoyAllowsThePlaceAndSaysThePageShowsTheDecoy() {
        let effect = PlaceEdit.zoneEffect(latitude: 35.0118, longitude: 135.7683,
                                          filter: ZoneFilter(zones: [home, hotel], unconfirmed: []))
        XCTAssertEqual(effect, .decoy)
        XCTAssertTrue(effect.allowsPick)
        XCTAssertEqual(effect.message, "The page will show this zone's decoy point.")
    }

    /// The server shows the decoy only once it has the zone, as for captures.
    func testADecoyTheServerMayNotHaveYetRefuses() {
        let effect = PlaceEdit.zoneEffect(latitude: 35.0118, longitude: 135.7683,
                                          filter: ZoneFilter(zones: [home, hotel], unconfirmed: [hotel.id]))
        XCTAssertEqual(effect, .decoyNotInUse)
        XCTAssertFalse(effect.allowsPick)
        XCTAssertEqual(effect.message,
                       "This spot is inside a privacy zone whose decoy is not in use yet. It can be chosen two minutes after the zone has synced.")
    }

    func testAZoneThatHidesLocationsWinsOverADecoy() {
        let overlapping = PrivacyZone(id: "overlap", name: "Café", lat: 35.0118, lon: 135.7683, radiusM: 100, kind: .home)
        let effect = PlaceEdit.zoneEffect(latitude: 35.0118, longitude: 135.7683,
                                          filter: ZoneFilter(zones: [hotel, overlapping], unconfirmed: []))
        XCTAssertEqual(effect, .hidden)
    }

    func testNoPlaceCanBePickedWhileZonesMayBeMissing() {
        for zones in [[], [home, hotel]] {
            let effect = PlaceEdit.zoneEffect(latitude: 40.0, longitude: -100.0,
                                              filter: ZoneFilter(zones: zones, unconfirmed: [], isComplete: false))
            XCTAssertEqual(effect, .zonesUnknown)
            XCTAssertFalse(effect.allowsPick)
            XCTAssertEqual(effect.message, ZoneFilter.incompleteNotice)
        }
    }

    func testTheDecoyItselfCanBePicked() throws {
        let decoy = try XCTUnwrap(hotel.maskTo)
        let effect = PlaceEdit.zoneEffect(latitude: decoy.lat, longitude: decoy.lon,
                                          filter: ZoneFilter(zones: [hotel], unconfirmed: []))
        XCTAssertTrue(effect.allowsPick)
    }

    // MARK: Removing a place

    /// A trip page places an event at the fix nearest in time. Outside a trip
    /// there are no fixes to borrow from.
    func testARemovedPlaceIsBorrowedOnlyInsideATrip() {
        XCTAssertEqual(PlaceEdit.removalNote(inTrip: true),
                       "Without a place of its own, the page puts it at the nearest position recorded within 15 minutes, if there is one.")
        XCTAssertEqual(PlaceEdit.removalNote(inTrip: false),
                       "This event is not part of a trip, so the page shows it without a place.")
    }
}

/// Where the place picker starts for an event without a place.
@MainActor
final class PlacePickerStartTests: XCTestCase {
    private var fixture: StoreFixture!
    private let start = Date(timeIntervalSince1970: 1_782_000_000)

    override func setUp() async throws {
        fixture = try StoreFixture()
    }

    override func tearDown() async throws {
        fixture = nil
    }

    private func fix(at offset: TimeInterval, latitude: Double) -> Event {
        fixture.store.create(type: .locationStream, createdAt: start + offset,
                             metadata: ["latitude": .double(latitude), "longitude": 135.7681])
    }

    func testItStartsAtTheEventNearestInTimeThatHasAPlace() {
        fixture.trips.startTrip(named: "Kyoto", publishWhileLive: true, at: start)
        _ = fix(at: 60, latitude: 35.001)
        _ = fix(at: 1_000, latitude: 35.002)
        _ = fixture.store.create(type: .note, createdAt: start + 1_150, text: "No place either")
        let photo = fixture.store.create(type: .photo, createdAt: start + 1_200, text: "No place")
        _ = fix(at: 1_500, latitude: 35.003)

        XCTAssertEqual(fixture.store.nearestLocatedEvent(to: photo)?.latitude, 35.002)
    }

    func testOnlyTheEventsOwnTripCount() {
        let kyoto = fixture.trips.startTrip(named: "Kyoto", publishWhileLive: true, at: start)
        let photo = fixture.store.create(type: .photo, createdAt: start + 600, text: "No place")
        fixture.trips.endTrip(at: start + 900)
        _ = fix(at: 1_000, latitude: 35.002)   // untripped
        XCTAssertEqual(photo.tripId, kyoto.id)

        XCTAssertNil(fixture.store.nearestLocatedEvent(to: photo))
    }
}
