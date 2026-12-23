import Foundation

/// A permanent scrub filter around a sensitive place (PRD §4.6); the Codable
/// shape matches the `/v1/privacy-zones` wire format exactly (docs/DATA_MODEL.md).
/// `id` stays a String (JULY4 report S1): decoding it as UUID made ONE
/// unfamiliar zone nil the whole list on sync. `polygon` ([lon, lat] GeoJSON
/// order) replaces the circle test when present; the circle stays required so
/// old clients degrade to over-dropping. `maskTo` zones relocate coordinates
/// to the decoy server-side.
struct PrivacyZone: Codable, Equatable, Identifiable {
    enum Kind: String, Codable, CaseIterable, Sendable {
        case home
        case lodging

        var label: String {
            switch self {
            case .home: return "Home"
            case .lodging: return "Lodging"
            }
        }

        var systemImage: String {
            switch self {
            case .home: return "house.fill"
            case .lodging: return "bed.double.fill"
            }
        }
    }

    struct Center: Codable, Equatable {
        var lat: Double
        var lon: Double
    }

    /// Where in-zone coordinates get relocated to (server-side, at every exit).
    struct MaskPoint: Codable, Equatable {
        var lat: Double
        var lon: Double
        var name: String?
    }

    static let defaultRadiusM: Double = 400

    let id: String
    var name: String
    var center: Center
    var radiusM: Double
    var kind: Kind
    /// Optional geofence ring, [lon, lat] order; closing vertex optional.
    var polygon: [[Double]]?
    /// Present → this zone masks instead of dropping.
    var maskTo: MaskPoint?

    init(id: String = UUID().uuidString,
         name: String,
         lat: Double,
         lon: Double,
         radiusM: Double = PrivacyZone.defaultRadiusM,
         kind: Kind,
         polygon: [[Double]]? = nil,
         maskTo: MaskPoint? = nil) {
        self.id = id
        self.name = name
        self.center = Center(lat: lat, lon: lon)
        self.radiusM = radiusM
        self.kind = kind
        self.polygon = polygon
        self.maskTo = maskTo
    }
}

extension PrivacyZone {
    /// The polygon when it replaces the circle as the boundary: 3 or more
    /// `[lon, lat]` pairs, the shape the server's schema accepts. Any other
    /// polygon leaves the circle as the boundary. `GET /v1/privacy-zones`
    /// returns the stored list unchecked, so a malformed ring can reach the
    /// phone.
    var boundaryRing: [[Double]]? {
        guard let polygon, polygon.count >= 3, polygon.allSatisfy({ $0.count == 2 }) else { return nil }
        return polygon
    }
}

/// Client capture-drop enforcement (PRD §4.6, layer a): a fix that must stay
/// off the record is never queued, because what never leaves the phone cannot
/// leak.
///
/// - A zone without `maskTo` drops every fix inside it.
/// - A zone with `maskTo` uploads its fixes, and the server moves them to the
///   decoy wherever they are shown. The server can do that only once it holds
///   the zone as the phone does, so a zone listed in `unconfirmed` drops like a
///   zone without a decoy.
/// - The decoy of a zone that uploads is always capturable, mirroring the
///   server's `zoneVerdict`.
/// - While zones may be missing on the phone, every fix is dropped, because it
///   may be inside one of them.
struct ZoneFilter: Equatable {
    let zones: [PrivacyZone]
    /// Ids of zones the server may not hold as the phone does: changed here and
    /// not yet uploaded, or confirmed too recently for every server layer to
    /// have read the change (`ZoneSync.unconfirmedIDs`).
    let unconfirmed: Set<String>
    /// False while zones may be missing (`PrivacyZoneStore.gap`).
    let isComplete: Bool

    /// Shown where a position would be used, while `isComplete` is false.
    static let incompleteNotice =
        "Privacy zones may be missing on this phone, so no position is saved. See Settings → Privacy zones."

    init(zones: [PrivacyZone], unconfirmed: Set<String>, isComplete: Bool = true) {
        self.zones = zones
        self.unconfirmed = unconfirmed
        self.isComplete = isComplete
    }

    /// A filter for which the server has confirmed no zone, so every zone
    /// drops, decoy or not. `PrivacyZoneStore.filter` knows the confirmed ones.
    init(zones: [PrivacyZone]) {
        self.init(zones: zones, unconfirmed: Set(zones.map(\.id)))
    }

    /// True when fixes inside the zone are uploaded for the server to move.
    private func masks(_ zone: PrivacyZone) -> Bool {
        zone.maskTo != nil && !unconfirmed.contains(zone.id)
    }

    /// True when the fix must be capture-dropped: inside a zone that does not
    /// upload (polygon when present, else the circle; boundary counts as inside —
    /// when in doubt, drop), and not exactly the decoy of a zone that does.
    /// True for every fix while zones may be missing.
    func excludes(lat: Double, lon: Double) -> Bool {
        guard isComplete else { return true }
        if zones.contains(where: { masks($0) && $0.maskTo?.lat == lat && $0.maskTo?.lon == lon }) {
            return false
        }
        return zones.contains { zone in
            !masks(zone) && Self.pointInZone(lat: lat, lon: lon, zone: zone)
        }
    }

    /// True inside any zone, whatever the zone does with the fix.
    func covers(lat: Double, lon: Double) -> Bool {
        zones.contains { Self.pointInZone(lat: lat, lon: lon, zone: $0) }
    }

    /// True for a zone with a decoy that drops fixes until the server has
    /// confirmed it.
    func holdsBack(_ zone: PrivacyZone) -> Bool {
        zone.maskTo != nil && unconfirmed.contains(zone.id)
    }

    /// Geometry mirror of services/shared/src/zones.ts `pointInZone`: the
    /// polygon REPLACES the circle test when present.
    static func pointInZone(lat: Double, lon: Double, zone: PrivacyZone) -> Bool {
        if let ring = zone.boundaryRing {
            return pointInRing(lat: lat, lon: lon, ring: ring)
        }
        return GeoMath.haversineMeters(lat1: lat, lon1: lon,
                                       lat2: zone.center.lat, lon2: zone.center.lon) <= zone.radiusM
    }

    /// Colinearity/on-edge tolerance in degrees (≈ 0.1 mm) — boundary errs private.
    private static let edgeEps = 1e-9

    private static func onSegment(lon: Double, lat: Double,
                                  a: [Double], b: [Double]) -> Bool {
        let cross = (b[0] - a[0]) * (lat - a[1]) - (b[1] - a[1]) * (lon - a[0])
        if abs(cross) > edgeEps { return false }
        let dot = (lon - a[0]) * (lon - b[0]) + (lat - a[1]) * (lat - b[1])
        return dot <= edgeEps
    }

    /// Ray casting in plate-carrée lon/lat space — fine at neighborhood scale
    /// away from the poles/antimeridian. Edge and vertex points count as
    /// inside. Port of the server implementation, kept vertex-for-vertex in
    /// sync so client and server never disagree about a boundary fix.
    private static func pointInRing(lat: Double, lon: Double, ring: [[Double]]) -> Bool {
        // tolerate closed rings (first vertex repeated last)
        var open = ring
        if let first = ring.first, let last = ring.last,
           ring.count > 1, first == last {
            open = Array(ring.dropLast())
        }
        guard open.count >= 3 else { return false }
        var inside = false
        var j = open.count - 1
        for i in 0..<open.count {
            let a = open[j]
            let b = open[i]
            if onSegment(lon: lon, lat: lat, a: a, b: b) { return true }
            if (a[1] > lat) != (b[1] > lat),
               lon < ((b[0] - a[0]) * (lat - a[1])) / (b[1] - a[1]) + a[0] {
                inside.toggle()
            }
            j = i
        }
        return inside
    }
}

/// Overnight-camp detection for the auto-prompt (PRD §4.6, creation path 3).
enum OvernightDwell {
    /// A dwell qualifies when it lasts > 6 h and spans any part of the
    /// 00:00–05:00 window in local time.
    static func qualifies(start: Date, end: Date,
                          calendar: Calendar = .current,
                          minimumHours: Double = 6) -> Bool {
        guard end.timeIntervalSince(start) >= minimumHours * 3600 else { return false }
        var midnight = calendar.startOfDay(for: start)
        while midnight <= end {
            let windowEnd = midnight.addingTimeInterval(5 * 3600)
            if start < windowEnd && end > midnight { return true }
            guard let next = calendar.date(byAdding: .day, value: 1, to: midnight) else { break }
            midnight = next
        }
        return false
    }
}
