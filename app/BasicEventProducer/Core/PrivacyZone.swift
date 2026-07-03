import Foundation

/// A permanent scrub filter around a sensitive place (PRD §4.6):
/// `{id, name, center{lat,lon}, radiusM (default 400), kind: home|lodging}`.
/// The Codable shape matches the `/v1/privacy-zones` wire format exactly.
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

    static let defaultRadiusM: Double = 400

    let id: UUID
    var name: String
    var center: Center
    var radiusM: Double
    var kind: Kind

    init(id: UUID = UUID(),
         name: String,
         lat: Double,
         lon: Double,
         radiusM: Double = PrivacyZone.defaultRadiusM,
         kind: Kind) {
        self.id = id
        self.name = name
        self.center = Center(lat: lat, lon: lon)
        self.radiusM = radiusM
        self.kind = kind
    }
}

/// Client capture-drop enforcement (PRD §4.6, layer a): fixes inside any zone
/// are never queued — what never leaves the phone can't leak. Pure logic,
/// unit-tested for interior / boundary / exterior points.
struct ZoneFilter: Equatable {
    let zones: [PrivacyZone]

    /// True when the coordinate falls inside (or exactly on the boundary of)
    /// any zone. Boundary counts as inside — when in doubt, drop.
    func excludes(lat: Double, lon: Double) -> Bool {
        zones.contains { zone in
            GeoMath.haversineMeters(lat1: lat, lon1: lon,
                                    lat2: zone.center.lat, lon2: zone.center.lon) <= zone.radiusM
        }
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
