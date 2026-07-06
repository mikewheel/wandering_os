import Foundation
import CoreLocation

extension JSONValue {
    /// Numeric value regardless of whether it decoded as int or double.
    var doubleValue: Double? {
        switch self {
        case .double(let d): return d
        case .int(let i): return Double(i)
        default: return nil
        }
    }
}

/// Geo accessors over the location metadata written by `LocationService`.
extension Event {
    var latitude: Double? { metadata["latitude"]?.doubleValue }
    var longitude: Double? { metadata["longitude"]?.doubleValue }
    var horizontalAccuracy: Double? { metadata["horizontalAccuracy"]?.doubleValue }

    /// Coordinate for events that carry their own fix — location types always
    /// do; any content event may too via the "Include Location" toggle.
    var coordinate: CLLocationCoordinate2D? {
        guard let latitude, let longitude else { return nil }
        return CLLocationCoordinate2D(latitude: latitude, longitude: longitude)
    }
}
