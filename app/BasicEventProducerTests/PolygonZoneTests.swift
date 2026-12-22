import XCTest
@testable import BasicEventProducer

/// JULY4 report S1/S2: polygon geofences + mask-to-point, client side.
/// Geometry mirrors services/shared/src/zones.ts exactly — a polygon REPLACES
/// the circle test when present (the circle stays required on the wire so old
/// clients over-drop safely). A zone with `maskTo` that the server has
/// confirmed does not capture-drop: its fixes upload so the server can mask
/// them at every exit layer. An unconfirmed one drops like any other zone.
final class PolygonZoneTests: XCTestCase {
    // A triangle around Boston's West End-ish block, [lon, lat] GeoJSON order.
    private let ring: [[Double]] = [
        [-71.071, 42.3608],
        [-71.0672, 42.3689],
        [-71.058, 42.3655],
    ]
    private let interior = (lat: 42.365, lon: -71.066) // inside the triangle
    // Inside the 800 m bounding circle but OUTSIDE the triangle.
    private let inCircleOutsideRing = (lat: 42.3608, lon: -71.059)

    private func zone(polygon: [[Double]]?, maskTo: PrivacyZone.MaskPoint? = nil) -> PrivacyZone {
        PrivacyZone(name: "West End",
                    lat: 42.3651, lon: -71.0645,
                    radiusM: 800, kind: .home,
                    polygon: polygon, maskTo: maskTo)
    }

    // MARK: polygon geometry (mirrors shared pointInZone)

    func testPolygonInteriorExcluded() {
        let filter = ZoneFilter(zones: [zone(polygon: ring)])
        XCTAssertTrue(filter.excludes(lat: interior.lat, lon: interior.lon))
    }

    func testPolygonReplacesCircle() {
        // in the circle, outside the ring → polygon wins → not excluded
        let filter = ZoneFilter(zones: [zone(polygon: ring)])
        XCTAssertFalse(filter.excludes(lat: inCircleOutsideRing.lat, lon: inCircleOutsideRing.lon))
        // without a polygon the same point WOULD be excluded (circle rule)
        XCTAssertTrue(ZoneFilter(zones: [zone(polygon: nil)])
            .excludes(lat: inCircleOutsideRing.lat, lon: inCircleOutsideRing.lon))
    }

    func testPolygonVertexAndEdgeCountAsInside() {
        let filter = ZoneFilter(zones: [zone(polygon: ring)])
        // a vertex
        XCTAssertTrue(filter.excludes(lat: 42.3608, lon: -71.071))
        // midpoint of the first edge
        let midLat = (42.3608 + 42.3689) / 2
        let midLon = (-71.071 + -71.0672) / 2
        XCTAssertTrue(filter.excludes(lat: midLat, lon: midLon))
    }

    func testClosedRingDecodesLikeOpenRing() {
        let closed = ring + [ring[0]]
        let filter = ZoneFilter(zones: [zone(polygon: closed)])
        XCTAssertTrue(filter.excludes(lat: interior.lat, lon: interior.lon))
        XCTAssertFalse(filter.excludes(lat: inCircleOutsideRing.lat, lon: inCircleOutsideRing.lon))
    }

    func testExteriorPasses() {
        let filter = ZoneFilter(zones: [zone(polygon: ring)])
        XCTAssertFalse(filter.excludes(lat: 42.40, lon: -71.10))
    }

    func testARingWithAMalformedVertexFallsBackToTheCircle() {
        // GET /v1/privacy-zones returns the stored list unchecked, so a ring
        // edited by hand in DynamoDB can reach the phone.
        let oneNumber: [[Double]] = [[-71.071, 42.3608], [-71.0672], [-71.058, 42.3655]]
        let threeNumbers: [[Double]] = ring.map { $0 + [12] }
        for polygon in [oneNumber, threeNumbers] {
            let broken = zone(polygon: polygon)
            XCTAssertNil(broken.boundaryRing)
            let filter = ZoneFilter(zones: [broken])
            XCTAssertTrue(filter.excludes(lat: inCircleOutsideRing.lat, lon: inCircleOutsideRing.lon),
                          "the circle is the boundary")
            XCTAssertFalse(filter.excludes(lat: 42.40, lon: -71.10))
        }
        XCTAssertEqual(zone(polygon: ring).boundaryRing, ring)
        XCTAssertNil(zone(polygon: Array(ring.prefix(2))).boundaryRing)
        XCTAssertNil(zone(polygon: nil).boundaryRing)
    }

    // MARK: maskTo capture rule (S2)

    func testMaskZoneDoesNotCaptureDrop() {
        // In-zone fix, but the zone masks and the server has confirmed it →
        // upload; the server relocates it at every exit. Capture-dropping here
        // would defeat mask-to-point.
        let northStation = PrivacyZone.MaskPoint(lat: 42.36664, lon: -71.06196, name: "North Station")
        let filter = ZoneFilter(zones: [zone(polygon: ring, maskTo: northStation)], unconfirmed: [])
        XCTAssertFalse(filter.excludes(lat: interior.lat, lon: interior.lon))
    }

    func testAnUnconfirmedMaskZoneCaptureDrops() {
        // The server moves a fix to the decoy only once it holds the zone as
        // the phone does. Until then the fix stays on the phone.
        let northStation = PrivacyZone.MaskPoint(lat: 42.36664, lon: -71.06196, name: "North Station")
        let masked = zone(polygon: ring, maskTo: northStation)
        let waiting = ZoneFilter(zones: [masked], unconfirmed: [masked.id])
        XCTAssertTrue(waiting.excludes(lat: interior.lat, lon: interior.lon))
        XCTAssertTrue(waiting.holdsBack(masked))
        XCTAssertFalse(waiting.excludes(lat: 42.40, lon: -71.10), "outside the zone")

        let confirmed = ZoneFilter(zones: [masked], unconfirmed: ["another-zone"])
        XCTAssertFalse(confirmed.excludes(lat: interior.lat, lon: interior.lon))
        XCTAssertFalse(confirmed.holdsBack(masked))
    }

    func testAFilterMadeWithoutTheServersConfirmationsDropsInsideADecoyZone() {
        // Only the zone store knows which zones the server has confirmed. A
        // filter made without that list treats every decoy zone as waiting.
        let northStation = PrivacyZone.MaskPoint(lat: 42.36664, lon: -71.06196, name: "North Station")
        let masked = zone(polygon: ring, maskTo: northStation)
        let filter = ZoneFilter(zones: [masked])
        XCTAssertTrue(filter.excludes(lat: interior.lat, lon: interior.lon))
        XCTAssertTrue(filter.holdsBack(masked))
    }

    func testTheDecoyOfAnUnconfirmedZoneIsNotExempt() {
        // The decoy lies inside its own zone, which drops everything for now.
        let target = PrivacyZone.MaskPoint(lat: interior.lat, lon: interior.lon, name: "decoy")
        let masked = zone(polygon: ring, maskTo: target)
        XCTAssertFalse(ZoneFilter(zones: [masked], unconfirmed: []).excludes(lat: target.lat, lon: target.lon))
        XCTAssertTrue(ZoneFilter(zones: [masked], unconfirmed: [masked.id])
            .excludes(lat: target.lat, lon: target.lon))
    }

    func testADropZoneHoldsNothingBack() {
        // "Held back" describes a decoy zone that will upload later.
        let dropper = zone(polygon: ring)
        XCTAssertFalse(ZoneFilter(zones: [dropper], unconfirmed: [dropper.id]).holdsBack(dropper))
    }

    func testCoversIsTrueInsideAnyZone() {
        let masked = zone(polygon: ring, maskTo: .init(lat: 42.36664, lon: -71.06196, name: nil))
        let filter = ZoneFilter(zones: [masked], unconfirmed: [])
        XCTAssertFalse(filter.excludes(lat: interior.lat, lon: interior.lon))
        XCTAssertTrue(filter.covers(lat: interior.lat, lon: interior.lon))
        XCTAssertFalse(filter.covers(lat: 42.40, lon: -71.10))
        XCTAssertTrue(ZoneFilter(zones: [zone(polygon: nil)]).covers(lat: interior.lat, lon: interior.lon))
        XCTAssertFalse(ZoneFilter(zones: []).covers(lat: interior.lat, lon: interior.lon))
    }

    func testDropZoneStillCaptureDrops() {
        let filter = ZoneFilter(zones: [zone(polygon: ring, maskTo: nil)])
        XCTAssertTrue(filter.excludes(lat: interior.lat, lon: interior.lon))
    }

    func testOverlapDropWins() {
        // Same footprint twice: one masks, one drops → drop wins (errs private).
        let masked = zone(polygon: ring, maskTo: .init(lat: 42.36664, lon: -71.06196, name: nil))
        let dropper = zone(polygon: ring)
        let filter = ZoneFilter(zones: [masked, dropper], unconfirmed: [])
        XCTAssertTrue(filter.excludes(lat: interior.lat, lon: interior.lon))
    }

    func testMaskTargetItselfIsNeverDropped() {
        // The decoy is publicly claimed by design — even when a drop zone
        // covers it, a fix exactly there stays capturable (mirrors zoneVerdict).
        let target = PrivacyZone.MaskPoint(lat: interior.lat, lon: interior.lon, name: "decoy")
        let masked = zone(polygon: nil, maskTo: target)
        let dropper = zone(polygon: ring)
        let filter = ZoneFilter(zones: [masked, dropper], unconfirmed: [])
        XCTAssertFalse(filter.excludes(lat: interior.lat, lon: interior.lon))
    }

    // MARK: wire shape (golden — matches services/shared fixtures + zod schema)

    func testFixtureShapedZoneRoundTrips() throws {
        let json = """
        {
          "id": "0197f4a1-9999-4000-8000-000000000001",
          "name": "West End (Boston)",
          "kind": "home",
          "center": { "lat": 42.3651, "lon": -71.0645 },
          "radiusM": 800,
          "polygon": [[-71.071, 42.3608], [-71.0672, 42.3689], [-71.058, 42.3655]],
          "maskTo": { "lat": 42.36664, "lon": -71.06196, "name": "North Station commuter rail platform" }
        }
        """
        let zone = try JSONDecoder().decode(PrivacyZone.self, from: Data(json.utf8))
        XCTAssertEqual(zone.id, "0197f4a1-9999-4000-8000-000000000001")
        XCTAssertEqual(zone.polygon?.count, 3)
        XCTAssertEqual(zone.maskTo?.name, "North Station commuter rail platform")

        let reencoded = try JSONDecoder().decode(
            PrivacyZone.self, from: JSONEncoder().encode(zone))
        XCTAssertEqual(reencoded, zone)
    }

    func testCircleOnlyZoneStillDecodes() throws {
        // v1 shape (what the shipped app writes) — no polygon, no maskTo.
        let json = """
        {"id": "ABCD1234-0000-4000-8000-000000000001", "name": "Hotel",
         "center": {"lat": 37.77, "lon": -122.41}, "radiusM": 400, "kind": "lodging"}
        """
        let zone = try JSONDecoder().decode(PrivacyZone.self, from: Data(json.utf8))
        XCTAssertNil(zone.polygon)
        XCTAssertNil(zone.maskTo)
    }

    func testNonUUIDStringIdDecodes() throws {
        // S1: a non-UUID id must decode — one odd zone used to nil the WHOLE list.
        let json = """
        {"id": "z-legacy", "name": "Legacy", "center": {"lat": 1, "lon": 2},
         "radiusM": 400, "kind": "home"}
        """
        XCTAssertEqual(try JSONDecoder().decode(PrivacyZone.self, from: Data(json.utf8)).id, "z-legacy")
    }
}
