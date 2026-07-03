import Foundation
import CoreLocation
import Observation

/// An overnight camp waiting for the "create a privacy zone?" prompt (PRD §4.6).
struct OvernightCampPrompt: Codable, Equatable {
    let lat: Double
    let lon: Double
    let locality: String?
    let detectedAt: Date
}

/// Owns the privacy-zone list (PRD §4.6): local persistence (UserDefaults JSON,
/// same style as `TripManager`), capture-drop filtering, and server sync —
/// `PUT /v1/privacy-zones` with the full list on every change, GET on launch.
///
/// The zones endpoint is derived from the produce URL by swapping its last path
/// component for `privacy-zones` (`…/v1/produce` → `…/v1/privacy-zones`).
@MainActor
@Observable
final class PrivacyZoneStore {
    private(set) var zones: [PrivacyZone]
    /// Set by the stream engine after an overnight camp; drives the foreground alert.
    var pendingPrompt: OvernightCampPrompt?
    var isSyncing = false
    var lastSyncError: String?
    var lastSyncedAt: Date?

    @ObservationIgnored private let settings: AppSettings
    @ObservationIgnored private let defaults: UserDefaults

    init(settings: AppSettings, defaults: UserDefaults = .standard) {
        self.settings = settings
        self.defaults = defaults
        zones = Self.decode([PrivacyZone].self, from: defaults, key: Key.zones) ?? []
        pendingPrompt = Self.decode(OvernightCampPrompt.self, from: defaults, key: Key.prompt)
        // Client pulls the server copy on launch (PRD §4.6).
        Task { await pull() }
    }

    var filter: ZoneFilter { ZoneFilter(zones: zones) }

    // MARK: Editing (every change pushes the full list)

    func add(_ zone: PrivacyZone) {
        zones.append(zone)
        persist()
        Task { await push() }
    }

    func update(_ zone: PrivacyZone) {
        guard let index = zones.firstIndex(where: { $0.id == zone.id }) else { return }
        zones[index] = zone
        persist()
        Task { await push() }
    }

    func remove(_ zone: PrivacyZone) {
        zones.removeAll { $0.id == zone.id }
        persist()
        Task { await push() }
    }

    /// "I'm staying here" / overnight-prompt helper: a lodging zone at a fix.
    @discardableResult
    func addLodgingZone(at coordinate: CLLocationCoordinate2D, locality: String?) -> PrivacyZone {
        let name = locality.map { "Lodging near \($0)" } ?? "Lodging"
        let zone = PrivacyZone(name: name,
                               lat: coordinate.latitude,
                               lon: coordinate.longitude,
                               kind: .lodging)
        add(zone)
        return zone
    }

    // MARK: Overnight prompt

    func registerOvernightCamp(at coordinate: CLLocationCoordinate2D, locality: String?) {
        // Never prompt for a spot already covered by a zone.
        guard !filter.excludes(lat: coordinate.latitude, lon: coordinate.longitude) else { return }
        pendingPrompt = OvernightCampPrompt(lat: coordinate.latitude,
                                            lon: coordinate.longitude,
                                            locality: locality,
                                            detectedAt: Date())
        persist()
    }

    func acceptPrompt() {
        guard let prompt = pendingPrompt else { return }
        addLodgingZone(at: CLLocationCoordinate2D(latitude: prompt.lat, longitude: prompt.lon),
                       locality: prompt.locality)
        clearPrompt()
    }

    func clearPrompt() {
        pendingPrompt = nil
        persist()
    }

    // MARK: Server sync

    /// `…/v1/produce` → `…/v1/privacy-zones`; nil when no produce endpoint is set.
    var zonesURL: URL? {
        guard let produce = settings.produceURL, produce.path.count > 1 else { return nil }
        return produce.deletingLastPathComponent().appendingPathComponent("privacy-zones")
    }

    /// GET the server copy; on success it replaces the local list.
    func pull() async {
        guard let url = zonesURL else { return }
        isSyncing = true
        defer { isSyncing = false }
        do {
            let (data, response) = try await URLSession.shared.data(for: request(url: url, method: "GET"))
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else { return }
            if let serverZones = Self.parseZoneList(data) {
                zones = serverZones
                persist()
                lastSyncedAt = Date()
                lastSyncError = nil
            }
        } catch {
            lastSyncError = error.localizedDescription
        }
    }

    /// PUT the full list with the owner token.
    func push() async {
        guard let url = zonesURL else { return }
        isSyncing = true
        defer { isSyncing = false }
        do {
            var putRequest = request(url: url, method: "PUT")
            putRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
            putRequest.httpBody = try JSONEncoder().encode(zones)
            let (_, response) = try await URLSession.shared.data(for: putRequest)
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                lastSyncError = "HTTP \((response as? HTTPURLResponse)?.statusCode ?? 0)"
                return
            }
            lastSyncedAt = Date()
            lastSyncError = nil
        } catch {
            lastSyncError = error.localizedDescription
        }
    }

    private func request(url: URL, method: String) -> URLRequest {
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if !settings.authToken.isEmpty {
            request.setValue("Bearer \(settings.authToken)", forHTTPHeaderField: "Authorization")
        }
        return request
    }

    /// Accept either a bare array or `{"zones": […]}`.
    private static func parseZoneList(_ data: Data) -> [PrivacyZone]? {
        struct Wrapped: Decodable { let zones: [PrivacyZone] }
        let decoder = JSONDecoder()
        if let list = try? decoder.decode([PrivacyZone].self, from: data) { return list }
        if let wrapped = try? decoder.decode(Wrapped.self, from: data) { return wrapped.zones }
        return nil
    }

    // MARK: Persistence

    private func persist() {
        Self.encode(zones, to: defaults, key: Key.zones)
        Self.encode(pendingPrompt, to: defaults, key: Key.prompt)
    }

    private static func decode<T: Decodable>(_ type: T.Type, from defaults: UserDefaults, key: String) -> T? {
        guard let data = defaults.data(forKey: key) else { return nil }
        return try? JSONDecoder().decode(type, from: data)
    }

    private static func encode<T: Encodable>(_ value: T?, to defaults: UserDefaults, key: String) {
        guard let value, let data = try? JSONEncoder().encode(value) else {
            defaults.removeObject(forKey: key)
            return
        }
        defaults.set(data, forKey: key)
    }

    private enum Key {
        static let zones = "privacyZones.list"
        static let prompt = "privacyZones.pendingPrompt"
    }
}
