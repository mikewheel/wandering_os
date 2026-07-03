import Foundation
import CoreLocation

/// Battery-vs-accuracy tracking profiles (PRD §4.3). Camp is not a selectable
/// profile — the engine drops into it automatically when you stop moving.
///
/// `CLLocationUpdate.liveUpdates` takes a `LiveConfiguration` hint instead of the
/// old desiredAccuracy/distanceFilter knobs, so the distance filter is applied by
/// the engine itself on incoming fixes.
enum LocationProfile: String, Codable, CaseIterable, Identifiable, Sendable {
    case stroll
    case transit
    case precision

    var id: String { rawValue }

    var label: String {
        switch self {
        case .stroll: return "Stroll"
        case .transit: return "Transit"
        case .precision: return "Precision"
        }
    }

    var subtitle: String {
        switch self {
        case .stroll: return "12 m spacing · ~4–6%/hr"
        case .transit: return "100 m spacing · ~1–2%/hr"
        case .precision: return "5 m spacing · ~8–12%/hr — battery hungry"
        }
    }

    /// Minimum meters between emitted fixes.
    var distanceFilterMeters: Double {
        switch self {
        case .stroll: return 12
        case .transit: return 100
        case .precision: return 5
        }
    }

    /// Hint for `CLLocationUpdate.liveUpdates`.
    var liveConfiguration: CLLocationUpdate.LiveConfiguration {
        switch self {
        case .stroll: return .otherNavigation
        case .transit: return .automotiveNavigation
        case .precision: return .fitness
        }
    }
}
