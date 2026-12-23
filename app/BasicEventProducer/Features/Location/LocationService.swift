import Foundation
import CoreLocation
import Observation

enum LocationError: LocalizedError {
    case denied
    case timedOut
    case superseded
    case zonesUnknown
    var errorDescription: String? {
        switch self {
        case .denied: return "Location access denied. Enable it in Settings."
        case .timedOut: return "Couldn't get a location fix in time."
        case .superseded: return "Replaced by a newer location request."
        case .zonesUnknown: return "Tracking is off because privacy zones may be missing on this phone. It can start once Settings → Privacy zones shows no warning."
        }
    }
}

/// App-scoped one-shot location provider (single fixes, trip-name suggestions,
/// privacy-zone placement). Continuous streaming lives in `LocationStreamEngine`.
@MainActor
@Observable
final class LocationService: NSObject, @preconcurrency CLLocationManagerDelegate {
    private let manager: CLLocationManager

    var authorizationStatus: CLAuthorizationStatus
    var latest: CLLocation?
    var lastError: String?

    @ObservationIgnored private var oneShotContinuation: CheckedContinuation<CLLocation, Error>?
    @ObservationIgnored private var pendingOneShot = false
    /// Guards timeout tasks against resuming a *later* one-shot's continuation.
    @ObservationIgnored private var oneShotGeneration = 0

    /// Whether a one-shot is currently awaiting resolution (tests use this to
    /// sequence overlapping requests deterministically).
    var hasPendingOneShot: Bool { oneShotContinuation != nil }

    /// Whether the auth-change hook is armed to `requestLocation()` once the
    /// user answers the permission dialog (tests use this to prove resolved
    /// one-shots disarm it — an armed hook with no live continuation would
    /// fire an orphan radio wake on a later grant).
    var hasPendingAuthorizationRequest: Bool { pendingOneShot }

    /// Tests give a manager that leaves the answers to them.
    init(manager: CLLocationManager = CLLocationManager()) {
        self.manager = manager
        authorizationStatus = manager.authorizationStatus
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyBest
    }

    // MARK: One-shot

    /// One timestamped fix. Pass a `timeout` to bound the wait (e.g. content
    /// geotags race `CaptureLocationPolicy.oneShotTimeout` so location can
    /// never block a capture); without one, CoreLocation's own pacing applies.
    /// Single-slot: a newer call supersedes a pending one, which throws
    /// `LocationError.superseded` (callers must never be stranded mid-await).
    func currentLocation(timeout: TimeInterval? = nil) async throws -> CLLocation {
        try await withCheckedThrowingContinuation { continuation in
            // A newer one-shot supersedes any pending one: resume the earlier
            // caller instead of stranding it. (Overwriting the slot would leak
            // the continuation, and the generation bump below would defeat its
            // timeout — a capture awaiting a geotag would then never save,
            // silently losing its content. §4.10: location never blocks or
            // fails a capture.)
            resumeOneShot(.failure(LocationError.superseded))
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

    /// One fix for a request that must not be given up to a newer one, such
    /// as the position of a new lodging zone: when another caller takes the
    /// slot over, it asks again, up to `attempts` times in all.
    func currentLocationAskingAgain(timeout: TimeInterval? = nil, attempts: Int = 5) async throws -> CLLocation {
        try await Self.askingAgain(attempts: attempts) { try await self.currentLocation(timeout: timeout) }
    }

    /// Runs `request` again while it ends superseded, up to `attempts` times
    /// in all, and returns or throws its first other outcome.
    static func askingAgain(attempts: Int, _ request: () async throws -> CLLocation) async throws -> CLLocation {
        var attempt = 1
        while true {
            do { return try await request() }
            catch LocationError.superseded where attempt < attempts { attempt += 1 }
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
        // Disarm the auth-change hook with its consumer: a one-shot resolved
        // here (timeout, supersede, denial, fix, or failure) no longer wants
        // the `requestLocation()` that a later permission grant would fire —
        // leaving it armed would spend an orphan radio wake (§4.9).
        pendingOneShot = false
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
