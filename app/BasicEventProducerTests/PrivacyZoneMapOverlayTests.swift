import XCTest
import CoreLocation
@testable import BasicEventProducer

/// The Settings → Privacy Zones map must draw the *enforced* boundary: when a
/// zone has a polygon, the overlay is that ring (not the radius circle), so what
/// the user sees matches what `ZoneFilter.pointInZone` actually scrubs. These
/// cover `PrivacyZone.polygonCoordinates`, the data the `MapPolygon` overlay
/// consumes. Uses the same triangle fixture as `PolygonZoneTests`.
final class PrivacyZoneMapOverlayTests: XCTestCase {
    // [lon, lat] GeoJSON order.
    private let ring: [[Double]] = [
        [-71.071, 42.3608],
        [-71.0672, 42.3689],
        [-71.058, 42.3655],
    ]

    private func zone(polygon: [[Double]]?) -> PrivacyZone {
        PrivacyZone(name: "West End", lat: 42.3651, lon: -71.0645,
                    radiusM: 800, kind: .home, polygon: polygon)
    }

    func testPolygonZoneMapsRingToCoordinates() throws {
        let coords = try XCTUnwrap(zone(polygon: ring).polygonCoordinates)
        XCTAssertEqual(coords.count, ring.count)
        // [lon, lat] -> (latitude, longitude), order preserved.
        for (vertex, coord) in zip(ring, coords) {
            XCTAssertEqual(coord.longitude, vertex[0], accuracy: 1e-12)
            XCTAssertEqual(coord.latitude, vertex[1], accuracy: 1e-12)
        }
    }

    func testCircleZoneHasNoPolygonCoordinates() {
        // No ring → nil → the view falls back to MapCircle(radiusM).
        XCTAssertNil(zone(polygon: nil).polygonCoordinates)
    }

    func testDegenerateRingFallsBackToCircle() {
        // Fewer than 3 vertices is not a drawable area; mirror pointInZone,
        // which ignores such a ring and uses the circle.
        XCTAssertNil(zone(polygon: [[-71.071, 42.3608], [-71.0672, 42.3689]]).polygonCoordinates)
    }

    func testRingWithAMalformedVertexFallsBackToCircle() {
        // The filter ignores a ring with a vertex that is not a [lon, lat]
        // pair, so the map draws the circle for it as well.
        XCTAssertNil(zone(polygon: [[-71.071, 42.3608], [-71.0672], [-71.058, 42.3655]]).polygonCoordinates)
        XCTAssertNil(zone(polygon: ring.map { $0 + [12] }).polygonCoordinates)
    }

    func testClosedRingIsDrawnVerbatim() throws {
        // A closed ring (first == last) is valid GeoJSON; MapPolygon closes the
        // path itself, so we hand it the vertices as-is.
        let closed = ring + [ring[0]]
        let coords = try XCTUnwrap(zone(polygon: closed).polygonCoordinates)
        XCTAssertEqual(coords.count, closed.count)
    }

    func testDrawnBoundaryMatchesEnforcedBoundary() throws {
        // The overlay ring must be the SAME geometry the filter enforces: every
        // drawn vertex is inside the zone per pointInZone (vertices count as
        // inside), so the picture can't drift from the scrub rule.
        let z = zone(polygon: ring)
        let coords = try XCTUnwrap(z.polygonCoordinates)
        for coord in coords {
            XCTAssertTrue(ZoneFilter.pointInZone(lat: coord.latitude, lon: coord.longitude, zone: z))
        }
    }

    // MARK: decoy dot (maskTo → map coordinate)

    func testMaskZoneExposesDecoyCoordinate() throws {
        let mask = PrivacyZone.MaskPoint(lat: 42.36664, lon: -71.06196, name: "North Station")
        let z = PrivacyZone(name: "West End", lat: 42.3651, lon: -71.0645,
                            radiusM: 800, kind: .home, polygon: ring, maskTo: mask)
        let decoy = try XCTUnwrap(z.maskCoordinate)
        XCTAssertEqual(decoy.latitude, 42.36664, accuracy: 1e-12)
        XCTAssertEqual(decoy.longitude, -71.06196, accuracy: 1e-12)
    }

    func testDropZoneHasNoDecoyCoordinate() {
        // No maskTo → no dot to draw.
        XCTAssertNil(zone(polygon: ring).maskCoordinate)
    }
}
