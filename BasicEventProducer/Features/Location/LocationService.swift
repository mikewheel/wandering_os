import Foundation
import CoreLocation
import Observation

enum LocationError: LocalizedError {
    case denied
    var errorDescription: String? {
        switch self {
        case .denied: return "Location access denied. Enable it in Settings."
        }
    }
}

/// App-scoped location manager supporting a one-shot fix and interval streaming.
///
/// Lives at app scope (injected via environment) so a tracking session keeps
/// running even if you navigate away from the location screen.
@MainActor
@Observable
final class LocationService: NSObject, @preconcurrency CLLocationManagerDelegate {
    private let manager = CLLocationManager()

    var authorizationStatus: CLAuthorizationStatus
    var latest: CLLocation?
    var isStreaming = false
    var sessionSampleCount = 0
    var lastError: String?

    @ObservationIgnored private var oneShotContinuation: CheckedContinuation<CLLocation, Error>?
    @ObservationIgnored private var pendingOneShot = false
    @ObservationIgnored private var pendingStreamStart = false
    @ObservationIgnored private var streamInterval: TimeInterval = 10
    @ObservationIgnored private var streamTimer: Timer?
    @ObservationIgnored private var onStreamSample: ((CLLocation) -> Void)?

    override init() {
        authorizationStatus = manager.authorizationStatus
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyBest
    }

    // MARK: One-shot

    func currentLocation() async throws -> CLLocation {
        try await withCheckedThrowingContinuation { continuation in
            oneShotContinuation = continuation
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

    // MARK: Streaming

    func startStreaming(interval: TimeInterval, onSample: @escaping (CLLocation) -> Void) {
        onStreamSample = onSample
        streamInterval = max(1, interval)
        switch manager.authorizationStatus {
        case .notDetermined:
            pendingStreamStart = true
            manager.requestWhenInUseAuthorization()
        case .authorizedWhenInUse, .authorizedAlways:
            beginStreaming()
        case .denied, .restricted:
            lastError = LocationError.denied.errorDescription
        @unknown default:
            beginStreaming()
        }
    }

    func stopStreaming() {
        isStreaming = false
        streamTimer?.invalidate()
        streamTimer = nil
        onStreamSample = nil
        manager.stopUpdatingLocation()
        manager.allowsBackgroundLocationUpdates = false
    }

    private func beginStreaming() {
        isStreaming = true
        sessionSampleCount = 0
        lastError = nil
        // Requires the "location" background mode (declared in Info.plist).
        manager.allowsBackgroundLocationUpdates = true
        manager.startUpdatingLocation()
        sample() // capture one immediately
        let timer = Timer(timeInterval: streamInterval, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.sample() }
        }
        RunLoop.main.add(timer, forMode: .common)
        streamTimer = timer
    }

    private func sample() {
        guard let location = manager.location ?? latest else { return }
        sessionSampleCount += 1
        onStreamSample?(location)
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
        if pendingStreamStart {
            if authorized { pendingStreamStart = false; beginStreaming() }
            else if denied { pendingStreamStart = false; lastError = LocationError.denied.errorDescription }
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
