import CoreLocation

extension PrivacyZone {
    /// The zone boundary to draw on the map, or `nil` when the zone is a plain
    /// radius circle. Mirrors `ZoneFilter.pointInZone`: a polygon ring of ≥3
    /// vertices REPLACES the circle as the authoritative boundary, so the map
    /// must render the ring — otherwise the drawn radius circle would lie about
    /// what actually gets scrubbed. Ring vertices are `[lon, lat]` (GeoJSON
    /// order); a malformed ring falls back to the circle, as it does in the filter.
    var polygonCoordinates: [CLLocationCoordinate2D]? {
        boundaryRing?.map { CLLocationCoordinate2D(latitude: $0[1], longitude: $0[0]) }
    }

    /// The decoy point (`maskTo`) as a map coordinate, for the "resolves here"
    /// dot on the zone map; `nil` for drop zones (nothing to relocate to).
    var maskCoordinate: CLLocationCoordinate2D? {
        maskTo.map { CLLocationCoordinate2D(latitude: $0.lat, longitude: $0.lon) }
    }
}

extension PrivacyZone.Center {
    var coordinate: CLLocationCoordinate2D { CLLocationCoordinate2D(latitude: lat, longitude: lon) }

    init(_ coordinate: CLLocationCoordinate2D) {
        self.init(lat: coordinate.latitude, lon: coordinate.longitude)
    }
}
