import Foundation

/// Ring geometry for zones edited on the phone. The server's schema accepts
/// rings that hide nothing, such as two distinct points, a line, or a ring that
/// crosses itself, so the editor checks a ring with these before it is saved.
enum ZoneGeometry {
    typealias Point = PrivacyZone.Center

    /// Decimal places kept for a point placed in the editor, about 0.1 m.
    /// Published coordinates are rounded the same way.
    static let decimals = 6

    static func snapped(_ point: Point) -> Point {
        let scale = pow(10, Double(decimals))
        return Point(lat: (point.lat * scale).rounded() / scale, lon: (point.lon * scale).rounded() / scale)
    }

    /// The ring as points, without the closing point and without repeated
    /// neighbours. Nil when a vertex is not a `[lon, lat]` pair.
    static func openRing(_ ring: [[Double]]) -> [Point]? {
        guard ring.allSatisfy({ $0.count == 2 }) else { return nil }
        var points: [Point] = []
        for vertex in ring {
            let point = Point(lat: vertex[1], lon: vertex[0])
            if points.last != point { points.append(point) }
        }
        if points.count > 1, points.first == points.last { points.removeLast() }
        return points
    }

    /// The points in wire order, `[lon, lat]`.
    static func wireRing(_ points: [Point]) -> [[Double]] {
        points.map { [$0.lon, $0.lat] }
    }

    // MARK: Crossing

    /// Twice the signed area of the triangle a, b, c: positive when c lies to
    /// the left of the line from a to b, zero when the three are in line.
    private static func turn(_ a: Point, _ b: Point, _ c: Point) -> Double {
        (b.lon - a.lon) * (c.lat - a.lat) - (b.lat - a.lat) * (c.lon - a.lon)
    }

    private static func inBox(_ a: Point, _ b: Point, _ p: Point) -> Bool {
        min(a.lon, b.lon) <= p.lon && p.lon <= max(a.lon, b.lon)
            && min(a.lat, b.lat) <= p.lat && p.lat <= max(a.lat, b.lat)
    }

    /// True when the two segments share a point, their ends included.
    private static func segmentsTouch(_ a1: Point, _ a2: Point, _ b1: Point, _ b2: Point) -> Bool {
        let d1 = turn(b1, b2, a1)
        let d2 = turn(b1, b2, a2)
        let d3 = turn(a1, a2, b1)
        let d4 = turn(a1, a2, b2)
        if ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0)) {
            return true
        }
        if d1 == 0, inBox(b1, b2, a1) { return true }
        if d2 == 0, inBox(b1, b2, a2) { return true }
        if d3 == 0, inBox(a1, a2, b1) { return true }
        if d4 == 0, inBox(a1, a2, b2) { return true }
        return false
    }

    /// True when two edges of the open ring meet anywhere other than the corner
    /// that neighbouring edges share, or when an edge runs back along the one
    /// before it. The ring test counts crossings, so the part of such a ring
    /// that is wound twice counts as outside the zone.
    static func crossesItself(_ ring: [Point]) -> Bool {
        let count = ring.count
        guard count >= 3 else { return false }
        for i in 0..<count {
            let start = ring[i], end = ring[(i + 1) % count], next = ring[(i + 2) % count]
            let back = (start.lon - end.lon) * (next.lon - end.lon) + (start.lat - end.lat) * (next.lat - end.lat)
            if turn(start, end, next) == 0, back > 0 { return true }
            for j in stride(from: i + 2, to: count, by: 1) where !(i == 0 && j == count - 1) {
                if segmentsTouch(start, end, ring[j], ring[(j + 1) % count]) { return true }
            }
        }
        return false
    }

    // MARK: Distances

    private static let metersPerDegree = 111_195.0

    /// Distance in meters from a point to the nearest edge of the ring, on a
    /// plane that touches the earth at the point. Port of `metersToRing` in
    /// services/shared/src/zones.ts.
    static func metersToRing(from point: Point, ring: [Point]) -> Double {
        let metersPerLon = metersPerDegree * cos(point.lat * .pi / 180)
        let local = ring.map { (x: ($0.lon - point.lon) * metersPerLon, y: ($0.lat - point.lat) * metersPerDegree) }
        var nearest = Double.infinity
        for i in local.indices {
            let a = local[(i + local.count - 1) % local.count], b = local[i]
            let dx = b.x - a.x, dy = b.y - a.y
            let lengthSquared = dx * dx + dy * dy
            let along = lengthSquared == 0 ? 0 : min(1, max(0, -(a.x * dx + a.y * dy) / lengthSquared))
            nearest = min(nearest, hypot(a.x + along * dx, a.y + along * dy))
        }
        return nearest
    }

    /// Great-circle distance in meters.
    static func meters(_ a: Point, _ b: Point) -> Double {
        GeoMath.haversineMeters(lat1: a.lat, lon1: a.lon, lat2: b.lat, lon2: b.lon)
    }

    /// The radius of the circle around `center` that reaches the farthest
    /// vertex, in whole meters and at least 1. A reader that only knows circles
    /// then hides at least the ring.
    static func coveringRadiusM(center: Point, ring: [Point]) -> Double {
        max(1, (ring.map { meters(center, $0) }.max() ?? 0).rounded(.up))
    }

    /// True when the ring's longitudes span 180° or more, as a ring drawn
    /// across the 180° meridian does. The ring test works on plain longitudes
    /// and cannot hold such a ring.
    static func spansHalfTheGlobe(_ ring: [Point]) -> Bool {
        guard let west = ring.map(\.lon).min(), let east = ring.map(\.lon).max() else { return false }
        return east - west >= 180
    }
}
