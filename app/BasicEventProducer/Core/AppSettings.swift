import Foundation
import Observation

/// User-configurable settings, persisted in `UserDefaults`.
@Observable
final class AppSettings {
    var produceURLString: String { didSet { defaults.set(produceURLString, forKey: Key.produceURL) } }
    var consumeURLString: String { didSet { defaults.set(consumeURLString, forKey: Key.consumeURL) } }
    var authToken: String { didSet { defaults.set(authToken, forKey: Key.authToken) } }
    var autoSend: Bool { didSet { defaults.set(autoSend, forKey: Key.autoSend) } }
    var attachDeviceContext: Bool { didSet { defaults.set(attachDeviceContext, forKey: Key.attachContext) } }
    /// Seconds between points while location streaming is active.
    var streamingInterval: TimeInterval { didSet { defaults.set(streamingInterval, forKey: Key.interval) } }

    @ObservationIgnored private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        produceURLString = defaults.string(forKey: Key.produceURL) ?? ""
        consumeURLString = defaults.string(forKey: Key.consumeURL) ?? ""
        authToken = defaults.string(forKey: Key.authToken) ?? ""
        autoSend = defaults.object(forKey: Key.autoSend) as? Bool ?? true
        attachDeviceContext = defaults.object(forKey: Key.attachContext) as? Bool ?? true
        streamingInterval = defaults.object(forKey: Key.interval) as? Double ?? 10
    }

    var produceURL: URL? { Self.validURL(produceURLString) }
    var consumeURL: URL? { Self.validURL(consumeURLString) }

    private static func validURL(_ raw: String) -> URL? {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty, let url = URL(string: s), url.scheme != nil, url.host != nil else { return nil }
        return url
    }

    private enum Key {
        static let produceURL = "settings.produceURL"
        static let consumeURL = "settings.consumeURL"
        static let authToken = "settings.authToken"
        static let autoSend = "settings.autoSend"
        static let attachContext = "settings.attachDeviceContext"
        static let interval = "settings.streamingInterval"
    }
}
