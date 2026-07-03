import Foundation

/// Pure spherical-geometry helpers shared by map stats and privacy-zone filtering.
enum GeoMath {
    /// Mean Earth radius in meters (IUGG).
    static let earthRadiusMeters = 6_371_008.8

    /// Great-circle distance between two coordinates, in meters (haversine).
    static func haversineMeters(lat1: Double, lon1: Double, lat2: Double, lon2: Double) -> Double {
        let dLat = (lat2 - lat1) * .pi / 180
        let dLon = (lon2 - lon1) * .pi / 180
        let a = sin(dLat / 2) * sin(dLat / 2)
            + cos(lat1 * .pi / 180) * cos(lat2 * .pi / 180) * sin(dLon / 2) * sin(dLon / 2)
        return 2 * earthRadiusMeters * asin(min(1, sqrt(a)))
    }

    /// Total length of a polyline of (lat, lon) points, in meters.
    static func pathMeters(_ points: [(lat: Double, lon: Double)]) -> Double {
        guard points.count > 1 else { return 0 }
        return zip(points, points.dropFirst()).reduce(0) { total, pair in
            total + haversineMeters(lat1: pair.0.lat, lon1: pair.0.lon,
                                    lat2: pair.1.lat, lon2: pair.1.lon)
        }
    }
}
