import Foundation
import CoreLocation

/// Best-effort geotag for an "Include Location" content capture
/// (note/photo/video/audio/LLM). Resolves the fix per `CaptureLocationPolicy`
/// — reuse a recent fix from the stream engine or the one-shot service (no
/// radio wake), else a fresh one-shot bounded by the policy timeout — then
/// applies the privacy-zone check. Returns metadata to merge, or `nil`; the
/// capture itself always proceeds (denial/timeout/in-zone just means no
/// coordinates).
@MainActor
enum CaptureGeotagger {
    static func metadata(location: LocationService,
                         engine: LocationStreamEngine,
                         zones: PrivacyZoneStore) async -> [String: JSONValue]? {
        guard let fix = await resolveFix(location: location, engine: engine),
              CaptureLocationPolicy.mayAttach(lat: fix.coordinate.latitude,
                                              lon: fix.coordinate.longitude,
                                              filter: zones.filter)
        else { return nil }
        return LocationService.metadata(for: fix)
    }

    private static func resolveFix(location: LocationService,
                                   engine: LocationStreamEngine) async -> CLLocation? {
        let candidate = latestFix(location: location, engine: engine)
        switch CaptureLocationPolicy.source(latestFixTimestamp: candidate?.timestamp) {
        case .reuse:
            return candidate
        case .oneShot:
            return try? await location.currentLocation(timeout: CaptureLocationPolicy.oneShotTimeout)
        }
    }

    /// Where the phone is, if a fix in hand is fresh enough to say so and lies
    /// in no zone that hides it. Does not wake the radio.
    static func placeInHand(location: LocationService,
                            engine: LocationStreamEngine,
                            zones: PrivacyZoneStore) -> MediaOrigin.Place? {
        guard let fix = latestFix(location: location, engine: engine),
              CaptureLocationPolicy.source(latestFixTimestamp: fix.timestamp) == .reuse,
              CaptureLocationPolicy.mayAttach(lat: fix.coordinate.latitude, lon: fix.coordinate.longitude,
                                              filter: zones.filter)
        else { return nil }
        return MediaOrigin.Place(latitude: fix.coordinate.latitude, longitude: fix.coordinate.longitude,
                                 altitude: fix.verticalAccuracy > 0 ? fix.altitude : nil,
                                 horizontalAccuracy: fix.horizontalAccuracy)
    }

    /// The newest fix in hand, of any age, without waking the radio.
    static func latestFix(location: LocationService, engine: LocationStreamEngine) -> CLLocation? {
        freshest(engine.latestFix, location.latest)
    }

    private static func freshest(_ a: CLLocation?, _ b: CLLocation?) -> CLLocation? {
        guard let a else { return b }
        guard let b else { return a }
        return a.timestamp >= b.timestamp ? a : b
    }
}
