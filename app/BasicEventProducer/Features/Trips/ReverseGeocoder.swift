import Foundation
import CoreLocation
import MapKit

/// Best-effort reverse geocoding for trip-name suggestions and zone prompts.
/// Uses MapKit's `MKReverseGeocodingRequest` (CLGeocoder is deprecated in iOS 26).
enum ReverseGeocoder {
    /// Locality name for a coordinate ("San Francisco"); nil when offline/unknown.
    static func locality(for location: CLLocation) async -> String? {
        guard let request = MKReverseGeocodingRequest(location: location) else { return nil }
        let representations = (try? await request.mapItems)?.first?.addressRepresentations
        return representations?.cityName ?? representations?.cityWithContext
    }
}
