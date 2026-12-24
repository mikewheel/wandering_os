import Foundation
import Observation

/// User-configurable settings, persisted in `UserDefaults`.
@Observable
final class AppSettings {
    var produceURLString: String { didSet { defaults.set(produceURLString, forKey: Key.produceURL) } }
    var consumeURLString: String { didSet { defaults.set(consumeURLString, forKey: Key.consumeURL) } }
    /// Published-blog base URL; `BlogURL` builds the trip page address from it (§4.7).
    var blogBaseURLString: String { didSet { defaults.set(blogBaseURLString, forKey: Key.blogBaseURL) } }
    /// Optional override for the live-mode control endpoint (`/v1/live`). Left
    /// blank it derives from the produce host, so most users never set it.
    var liveURLString: String { didSet { defaults.set(liveURLString, forKey: Key.liveURL) } }
    var authToken: String { didSet { defaults.set(authToken, forKey: Key.authToken) } }
    var autoSend: Bool { didSet { defaults.set(autoSend, forKey: Key.autoSend) } }
    var attachDeviceContext: Bool { didSet { defaults.set(attachDeviceContext, forKey: Key.attachContext) } }
    /// Read when a trip starts. Off, the trip's `trip_start` asks the server to
    /// hold its page until the trip ends (PRD §9.3).
    var publishWhileLive: Bool { didSet { defaults.set(publishWhileLive, forKey: Key.publishWhileLive) } }
    /// Battery-vs-accuracy profile for location streaming (PRD §4.3).
    var locationProfileRaw: String { didSet { defaults.set(locationProfileRaw, forKey: Key.locationProfile) } }
    /// "Media quality" Original: photos at full resolution instead of the 2048 px
    /// JPEG, videos as recorded instead of the 720p MP4 (§4.4). The stored key
    /// keeps the name it had when the setting covered photos only.
    var photoUploadOriginal: Bool { didSet { defaults.set(photoUploadOriginal, forKey: Key.photoOriginal) } }
    /// Hold attachments over 2 MB until the network path is not expensive (§4.4).
    var wifiOnlyLargeAttachments: Bool { didSet { defaults.set(wifiOnlyLargeAttachments, forKey: Key.wifiOnly) } }
    /// Selected backend for the LLM feature (see `ModelChoice` / `LLMBackends`).
    var llmModelRaw: String { didSet { defaults.set(llmModelRaw, forKey: Key.llmModel) } }
    /// Import Apple Watch workouts recorded during a trip (`WorkoutImporter`).
    var importWorkouts: Bool { didSet { defaults.set(importWorkouts, forKey: Key.importWorkouts) } }
    /// Also import the routes of those workouts, as fixes of the trip.
    var importWorkoutRoutes: Bool { didSet { defaults.set(importWorkoutRoutes, forKey: Key.importWorkoutRoutes) } }

    @ObservationIgnored private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        produceURLString = defaults.string(forKey: Key.produceURL) ?? ""
        consumeURLString = defaults.string(forKey: Key.consumeURL) ?? ""
        blogBaseURLString = defaults.string(forKey: Key.blogBaseURL) ?? ""
        liveURLString = defaults.string(forKey: Key.liveURL) ?? ""
        authToken = defaults.string(forKey: Key.authToken) ?? ""
        autoSend = defaults.object(forKey: Key.autoSend) as? Bool ?? true
        attachDeviceContext = defaults.object(forKey: Key.attachContext) as? Bool ?? true
        publishWhileLive = defaults.object(forKey: Key.publishWhileLive) as? Bool ?? true
        locationProfileRaw = defaults.string(forKey: Key.locationProfile) ?? LocationProfile.stroll.rawValue
        photoUploadOriginal = defaults.object(forKey: Key.photoOriginal) as? Bool ?? false
        wifiOnlyLargeAttachments = defaults.object(forKey: Key.wifiOnly) as? Bool ?? false
        llmModelRaw = defaults.string(forKey: Key.llmModel) ?? ModelChoice.default.rawValue
        importWorkouts = defaults.object(forKey: Key.importWorkouts) as? Bool ?? false
        importWorkoutRoutes = defaults.object(forKey: Key.importWorkoutRoutes) as? Bool ?? false
    }

    var locationProfile: LocationProfile {
        get { LocationProfile(rawValue: locationProfileRaw) ?? .stroll }
        set { locationProfileRaw = newValue.rawValue }
    }

    var llmModel: ModelChoice {
        get { ModelChoice(rawValue: llmModelRaw) ?? .default }
        set { llmModelRaw = newValue.rawValue }
    }

    var produceURL: URL? { Self.validURL(produceURLString) }
    var consumeURL: URL? { Self.validURL(consumeURLString) }
    var blogBaseURL: URL? { Self.validURL(blogBaseURLString) }

    /// The `/v1/live` control endpoint. Prefers the explicit override; otherwise
    /// derives from the produce URL (so `…/v1/produce` becomes `…/v1/live`) —
    /// the two always share a host.
    var liveURL: URL? {
        if let explicit = Self.validURL(liveURLString) { return explicit }
        return produceURL.map { Self.sibling("live", of: $0) }
    }

    /// `/v1/uploads`, which hands out links for attachments too large for the
    /// produce request.
    var uploadsURL: URL? { produceURL.map { Self.sibling("uploads", of: $0) } }

    /// `/v1/trips/<tripId>`, which tells the owner token a trip's name, and
    /// whether the trip is held, released or deleted.
    func tripURL(for tripId: UUID) -> URL? {
        produceURL.map { Self.sibling("trips", of: $0).appendingPathComponent(tripId.uuidString.lowercased()) }
    }

    /// `/v1/events/<eventId>`, which tells the owner token the text, time and
    /// place an event has now, and whether it was deleted.
    func eventURL(for eventId: UUID) -> URL? {
        produceURL.map { Self.sibling("events", of: $0).appendingPathComponent(eventId.uuidString.lowercased()) }
    }

    /// The produce URL with its last path component swapped for `name`. Any
    /// query or fragment on the produce URL is dropped so it can't ride along.
    private static func sibling(_ name: String, of produce: URL) -> URL {
        let swapped = produce.deletingLastPathComponent().appendingPathComponent(name)
        guard var components = URLComponents(url: swapped, resolvingAgainstBaseURL: false) else {
            return swapped
        }
        components.query = nil
        components.fragment = nil
        return components.url ?? swapped
    }

    private static func validURL(_ raw: String) -> URL? {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty, let url = URL(string: s), url.scheme != nil, url.host != nil else { return nil }
        return url
    }

    private enum Key {
        static let produceURL = "settings.produceURL"
        static let consumeURL = "settings.consumeURL"
        static let blogBaseURL = "settings.blogBaseURL"
        static let liveURL = "settings.liveURL"
        static let authToken = "settings.authToken"
        static let autoSend = "settings.autoSend"
        static let attachContext = "settings.attachDeviceContext"
        static let publishWhileLive = "settings.publishWhileLive"
        static let locationProfile = "settings.locationProfile"
        static let photoOriginal = "settings.photoUploadOriginal"
        static let wifiOnly = "settings.wifiOnlyLargeAttachments"
        static let llmModel = "settings.llmModel"
        static let importWorkouts = "settings.importWorkouts"
        static let importWorkoutRoutes = "settings.importWorkoutRoutes"
    }
}
