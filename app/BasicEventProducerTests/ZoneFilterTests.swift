import XCTest
@testable import BasicEventProducer

/// PRD §4.6 / §15: interior and boundary fixes drop; exterior fixes pass.
final class ZoneFilterTests: XCTestCase {
    // A 400 m zone around a West End-ish coordinate.
    private let zone = PrivacyZone(name: "West End flat",
                                   lat: 49.2900, lon: -123.1330,
                                   radiusM: 400, kind: .home)

    func testInteriorPointIsExcluded() {
        let filter = ZoneFilter(zones: [zone])
        // ~110 m north of center.
        XCTAssertTrue(filter.excludes(lat: 49.2910, lon: -123.1330))
        XCTAssertTrue(filter.excludes(lat: zone.center.lat, lon: zone.center.lon)) // dead center
    }

    func testBoundaryPointIsExcluded() {
        // Make the boundary exact: radius = haversine distance to the point.
        let lat = 49.2930, lon = -123.1330
        let distance = GeoMath.haversineMeters(lat1: lat, lon1: lon,
                                               lat2: zone.center.lat, lon2: zone.center.lon)
        let boundaryZone = PrivacyZone(name: "boundary", lat: zone.center.lat,
                                       lon: zone.center.lon, radiusM: distance, kind: .home)
        XCTAssertTrue(ZoneFilter(zones: [boundaryZone]).excludes(lat: lat, lon: lon))
    }

    func testExteriorPointPasses() {
        let filter = ZoneFilter(zones: [zone])
        // ~550 m north of center.
        XCTAssertFalse(filter.excludes(lat: 49.2950, lon: -123.1330))
    }

    func testNoZonesExcludesNothing() {
        XCTAssertFalse(ZoneFilter(zones: []).excludes(lat: 49.29, lon: -123.13))
    }

    func testEveryPlaceIsExcludedWhileZonesMayBeMissing() {
        var masked = zone
        masked.maskTo = .init(lat: 49.2920, lon: -123.1300)
        let filter = ZoneFilter(zones: [masked], unconfirmed: [], isComplete: false)
        XCTAssertTrue(filter.excludes(lat: 49.2950, lon: -123.1330), "outside the zone")
        XCTAssertTrue(filter.excludes(lat: 49.2910, lon: -123.1330), "inside a zone the server has with its decoy")
        XCTAssertTrue(filter.excludes(lat: 49.2920, lon: -123.1300), "the decoy")
        XCTAssertTrue(ZoneFilter(zones: [], unconfirmed: [], isComplete: false).excludes(lat: 0, lon: 0))
    }

    func testAnyOfSeveralZonesExcludes() {
        let elsewhere = PrivacyZone(name: "Hotel", lat: 37.7793, lon: -122.4193,
                                    radiusM: 400, kind: .lodging)
        let filter = ZoneFilter(zones: [elsewhere, zone])
        XCTAssertTrue(filter.excludes(lat: 37.7790, lon: -122.4190))   // inside hotel zone
        XCTAssertFalse(filter.excludes(lat: 37.8000, lon: -122.4000))  // outside both
    }

    func testZoneWireShapeRoundTrips() throws {
        let data = try JSONEncoder().encode(zone)
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertNotNil(json["center"] as? [String: Any], "center must nest {lat, lon}")
        XCTAssertEqual((json["center"] as? [String: Any])?["lat"] as? Double, 49.29)
        XCTAssertEqual(json["kind"] as? String, "home")
        XCTAssertEqual(json["radiusM"] as? Double, 400)
        let decoded = try JSONDecoder().decode(PrivacyZone.self, from: data)
        XCTAssertEqual(decoded, zone)
    }
}

/// PRD §4.6 creation path 3: dwell > 6 h spanning 00:00–05:00 local.
final class OvernightDwellTests: XCTestCase {
    private var calendar: Calendar {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(secondsFromGMT: 0)!
        return cal
    }

    private func date(_ iso: String) -> Date {
        ISO8601DateFormatter().date(from: iso)!
    }

    func testOvernightCampQualifies() {
        // 21:00 → 07:00 next day (10 h, spans 00:00–05:00).
        XCTAssertTrue(OvernightDwell.qualifies(start: date("2026-07-01T21:00:00Z"),
                                               end: date("2026-07-02T07:00:00Z"),
                                               calendar: calendar))
    }

    func testDaytimeDwellDoesNotQualify() {
        // 09:00 → 17:00 (8 h, but never touches the overnight window).
        XCTAssertFalse(OvernightDwell.qualifies(start: date("2026-07-01T09:00:00Z"),
                                                end: date("2026-07-01T17:00:00Z"),
                                                calendar: calendar))
    }

    func testShortOvernightNapDoesNotQualify() {
        // 01:00 → 04:00 (in the window, but only 3 h < 6 h minimum).
        XCTAssertFalse(OvernightDwell.qualifies(start: date("2026-07-02T01:00:00Z"),
                                                end: date("2026-07-02T04:00:00Z"),
                                                calendar: calendar))
    }
}
