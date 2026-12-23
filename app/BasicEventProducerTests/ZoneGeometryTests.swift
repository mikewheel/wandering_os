import XCTest
@testable import BasicEventProducer

/// Ring checks behind the zone editor's rules. The edge distances repeat the
/// cases in services/shared/test/zones.test.ts, so the phone and the server
/// measure a boundary the same way.
final class ZoneGeometryTests: XCTestCase {
    private typealias Point = ZoneGeometry.Point

    private func p(_ lon: Double, _ lat: Double) -> Point { Point(lat: lat, lon: lon) }
    private func north(_ lat: Double, _ meters: Double) -> Double { lat + meters / 111_195 }

    // MARK: Rings on the wire and in the editor

    func testOpenRingDropsTheClosingPointAndRepeats() {
        let ring = ZoneGeometry.openRing([[0, 0], [0, 0], [1, 0], [1, 1], [0, 0]])
        XCTAssertEqual(ring, [p(0, 0), p(1, 0), p(1, 1)])
        XCTAssertEqual(ZoneGeometry.openRing([]), [])
    }

    func testOpenRingRefusesAVertexThatIsNotAPair() {
        XCTAssertNil(ZoneGeometry.openRing([[0], [1, 0], [1, 1]]))
        XCTAssertNil(ZoneGeometry.openRing([[0, 0, 5], [1, 0, 5], [1, 1, 5]]))
    }

    func testWireRingPutsLongitudeFirst() {
        let points = [p(-71.071, 42.3608), p(-71.0672, 42.3689), p(-71.058, 42.3655)]
        let wire = ZoneGeometry.wireRing(points)
        XCTAssertEqual(wire, [[-71.071, 42.3608], [-71.0672, 42.3689], [-71.058, 42.3655]])
        XCTAssertEqual(ZoneGeometry.openRing(wire), points)
    }

    // MARK: Crossing

    func testSimpleShapesDoNotCross() {
        XCTAssertFalse(ZoneGeometry.crossesItself([p(0, 0), p(1, 0), p(1, 1), p(0, 1)]), "square")
        XCTAssertFalse(ZoneGeometry.crossesItself([p(0, 0), p(1, 0), p(0, 1)]), "triangle")
        XCTAssertFalse(ZoneGeometry.crossesItself([p(0, 0), p(2, 0), p(2, 1), p(1, 1), p(1, 2), p(0, 2)]), "L")
        XCTAssertFalse(ZoneGeometry.crossesItself([p(0, 0), p(1, 0)]), "two points have no edges to cross")
    }

    func testCrossingShapesAreFound() {
        XCTAssertTrue(ZoneGeometry.crossesItself([p(0, 0), p(1, 1), p(1, 0), p(0, 1)]), "bow tie")
        let star = [0, 2, 4, 1, 3].map { step -> Point in
            let angle = 2 * Double.pi * Double(step) / 5
            return p(sin(angle), cos(angle))
        }
        XCTAssertTrue(ZoneGeometry.crossesItself(star), "five-pointed star")
        XCTAssertTrue(ZoneGeometry.crossesItself([p(0, 0), p(2, 0), p(1, 0)]), "three points on a line")
        XCTAssertTrue(ZoneGeometry.crossesItself([p(0, 0), p(2, 0), p(1, 0), p(1, 1)]), "a spike folds back")
        XCTAssertTrue(ZoneGeometry.crossesItself([p(0, 0), p(1, 1), p(2, 0), p(2, 2), p(1, 1), p(0, 2)]),
                      "a ring pinched at one point")
        XCTAssertTrue(ZoneGeometry.crossesItself([p(0, 0), p(2, 0), p(2, 2), p(1, 0), p(0, 2)]),
                      "a corner resting on another edge")
    }

    func testARepeatedPointCountsAsCrossing() {
        XCTAssertTrue(ZoneGeometry.crossesItself([p(0, 0), p(0, 0), p(1, 0)]), "two distinct points")
        XCTAssertTrue(ZoneGeometry.crossesItself([p(0, 0), p(0, 0), p(1, 0), p(1, 1)]))
    }

    // MARK: Distances

    func testEdgeDistanceMatchesTheServer() {
        // A square of about 222 m, open and closed.
        let square = [p(10, 0), p(10.002, 0), p(10.002, 0.002), p(10, 0.002)]
        for ring in [square, square + [square[0]]] {
            // 100 m north of the middle of the top edge.
            let above = ZoneGeometry.metersToRing(from: Point(lat: north(0.002, 100), lon: 10.001), ring: ring)
            XCTAssertGreaterThan(above, 99)
            XCTAssertLessThan(above, 101)
            // 100 m north and 100 m east of a corner: the corner is 141 m away.
            let corner = ZoneGeometry.metersToRing(
                from: Point(lat: north(0.002, 100), lon: 10.002 + 100 / 111_195), ring: ring)
            XCTAssertGreaterThan(corner, 140)
            XCTAssertLessThan(corner, 143)
        }

        // A repeated vertex.
        let repeated = [p(10, 0), p(10, 0), p(10.002, 0), p(10.002, 0.002)]
        let west = ZoneGeometry.metersToRing(from: Point(lat: 0, lon: 9.9995), ring: repeated)
        XCTAssertGreaterThan(west, 50)
        XCTAssertLessThan(west, 60)

        // 0.002 degrees of longitude is 111 m at 60 degrees north.
        let nordic = [p(10, 60), p(10.01, 60), p(10.01, 60.01), p(10, 60.01)]
        let high = ZoneGeometry.metersToRing(from: Point(lat: 60.005, lon: 9.998), ring: nordic)
        XCTAssertGreaterThan(high, 105)
        XCTAssertLessThan(high, 117)
    }

    func testEdgeDistanceIsInfiniteWithoutPoints() {
        XCTAssertEqual(ZoneGeometry.metersToRing(from: p(0, 0), ring: []), .infinity)
    }

    func testCoveringRadiusReachesTheFarthestVertex() {
        let center = Point(lat: 40, lon: -74)
        let ring = [p(-74.004, 39.997), p(-73.996, 39.997), p(-73.996, 40.003), p(-74.004, 40.003)]
        let radius = ZoneGeometry.coveringRadiusM(center: center, ring: ring)
        XCTAssertEqual(radius, 477)
        for vertex in ring {
            XCTAssertLessThanOrEqual(ZoneGeometry.meters(center, vertex), radius)
        }
        XCTAssertEqual(ZoneGeometry.coveringRadiusM(center: center, ring: [center]), 1,
                       "a radius the server accepts even for a single point")
    }

    // MARK: Placement

    func testSnapKeepsSixDecimals() {
        XCTAssertEqual(ZoneGeometry.snapped(Point(lat: 42.36638912345, lon: -71.06238987654)),
                       Point(lat: 42.366389, lon: -71.06239))
        let exact = Point(lat: 40.0015, lon: -74.002)
        XCTAssertEqual(ZoneGeometry.snapped(exact), exact)
    }

    func testSpanOfHalfTheGlobe() {
        XCTAssertTrue(ZoneGeometry.spansHalfTheGlobe([p(179.9, -16.9), p(-179.9, -16.9), p(-179.9, -16.7)]),
                      "a ring across the 180° meridian")
        XCTAssertFalse(ZoneGeometry.spansHalfTheGlobe([p(-71.071, 42.3608), p(-71.0672, 42.3689), p(-71.058, 42.3655)]))
        XCTAssertFalse(ZoneGeometry.spansHalfTheGlobe([]))
    }
}
