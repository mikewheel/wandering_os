import Foundation
import CoreLocation
import Observation

enum LocationError: LocalizedError {
    case denied
    case timedOut
    var errorDescription: String? {
        switch self {
        case .denied: return "Location access denied. Enable it in Settings."
        case .timedOut: return "Couldn't get a location fix in time."
        }
    }
}

/// App-scoped one-shot location provider (single fixes, trip-name suggestions,
/// privacy-zone placement). Continuous streaming lives in `LocationStreamEngine`.
@MainActor
@Observable
final class LocationService: NSObject, @preconcurrency CLLocationManagerDelegate {
    private let manager = CLLocationManager()

    var authorizationStatus: CLAuthorizationStatus
    var latest: CLLocation?
    var lastError: String?

    @ObservationIgnored private var oneShotContinuation: CheckedContinuation<CLLocation, Error>?
    @ObservationIgnored private var pendingOneShot = false
    /// Guards timeout tasks against resuming a *later* one-shot's continuation.
    @ObservationIgnored private var oneShotGeneration = 0

    override init() {
        authorizationStatus = manager.authorizationStatus
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyBest
    }

    // MARK: One-shot

    /// One timestamped fix. Pass a `timeout` to bound the wait (e.g. content
    /// geotags race `CaptureLocationPolicy.oneShotTimeout` so location can
    /// never block a capture); without one, CoreLocation's own pacing applies.
    func currentLocation(timeout: TimeInterval? = nil) async throws -> CLLocation {
        try await withCheckedThrowingContinuation { continuation in
            oneShotGeneration += 1
            oneShotContinuation = continuation
            if let timeout {
                let generation = oneShotGeneration
                Task { [weak self] in
                    try? await Task.sleep(for: .seconds(timeout))
                    guard let self, self.oneShotGeneration == generation else { return }
                    self.resumeOneShot(.failure(LocationError.timedOut))
                }
            }
            switch manager.authorizationStatus {
            case .notDetermined:
                pendingOneShot = true
                manager.requestWhenInUseAuthorization()
            case .authorizedWhenInUse, .authorizedAlways:
                manager.requestLocation()
            case .denied, .restricted:
                resumeOneShot(.failure(LocationError.denied))
            @unknown default:
                manager.requestLocation()
            }
        }
    }

    // MARK: Delegate

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        authorizationStatus = manager.authorizationStatus
        let authorized = manager.authorizationStatus == .authorizedWhenInUse
            || manager.authorizationStatus == .authorizedAlways
        let denied = manager.authorizationStatus == .denied
            || manager.authorizationStatus == .restricted

        if pendingOneShot {
            if authorized { pendingOneShot = false; manager.requestLocation() }
            else if denied { pendingOneShot = false; resumeOneShot(.failure(LocationError.denied)) }
        }
    }

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let location = locations.last else { return }
        latest = location
        resumeOneShot(.success(location))
    }

    func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        lastError = error.localizedDescription
        resumeOneShot(.failure(error))
    }

    private func resumeOneShot(_ result: Result<CLLocation, Error>) {
        guard let continuation = oneShotContinuation else { return }
        oneShotContinuation = nil
        continuation.resume(with: result)
    }

    // MARK: Metadata

    static func metadata(for location: CLLocation) -> [String: JSONValue] {
        var m: [String: JSONValue] = [
            "latitude": .double(location.coordinate.latitude),
            "longitude": .double(location.coordinate.longitude),
            "horizontalAccuracy": .double(location.horizontalAccuracy),
            "altitude": .double(location.altitude),
            "verticalAccuracy": .double(location.verticalAccuracy),
            "timestamp": .string(Formatters.iso(location.timestamp)),
        ]
        if location.speed >= 0 { m["speed"] = .double(location.speed) }
        if location.course >= 0 { m["course"] = .double(location.course) }
        return m
    }
}
