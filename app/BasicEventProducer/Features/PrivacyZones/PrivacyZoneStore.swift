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
/// same style as `TripManager`), capture-drop filtering, and server sync.
///
/// A sync fetches the server's list, merges the changes made here into it
/// (`ZoneSync`) and uploads the result. It runs at launch, on foreground, when
/// the network returns and after each edit. Until it succeeds the changes stay
/// on the phone, where they already filter captures.
///
/// A zone with a decoy uploads the positions inside it, and the server shows
/// the decoy in their place. Until the server has held the zone as the phone
/// does for `ZoneSync.settleSeconds`, `filter` drops those positions instead.
///
/// The zones endpoint is derived from the produce URL by swapping its last path
/// component for `privacy-zones` (`…/v1/produce` → `…/v1/privacy-zones`).
@MainActor
@Observable
final class PrivacyZoneStore {
    typealias Transport = (URLRequest) async throws -> (Data, URLResponse)

    /// What the phone may lack of the zones it was given.
    enum Gap: Equatable {
        /// It could not read every zone it had stored. A sync brings the
        /// server's list.
        case unread
        /// No sync brings the rest back, so the owner has to check the list
        /// (`confirmList`). Empty when nothing says what is missing.
        case lost([ZoneSync.LostChange])
    }

    private(set) var zones: [PrivacyZone]
    /// False after a zone stored on this phone could not be read, until a sync
    /// has brought a list in which the app can read every zone. This is stored
    /// too, because an edit made meanwhile stores a readable list that lacks
    /// the others.
    private var isListComplete: Bool
    /// Set by the stream engine after an overnight camp; drives the foreground alert.
    var pendingPrompt: OvernightCampPrompt?
    private(set) var lastSyncError: String?
    private(set) var lastSyncedAt: Date?
    private var pending: ZoneSync
    private var syncTask: Task<Void, Never>?

    @ObservationIgnored private let settings: AppSettings
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let transport: Transport
    @ObservationIgnored private let now: () -> Date

    /// Fetch-and-upload rounds in one sync before it gives up on a list that keeps changing.
    private static let maxRounds = 5

    /// `now` is the clock, which tests move.
    init(settings: AppSettings, defaults: UserDefaults = .standard,
         transport: @escaping Transport = { try await URLSession.shared.data(for: $0) },
         now: @escaping () -> Date = Date.init) {
        self.settings = settings
        self.defaults = defaults
        self.transport = transport
        self.now = now
        let stored = defaults.data(forKey: Key.zones)
        let list = stored.flatMap(Self.parseZoneList)
        let readable = list?.zones ?? []
        zones = readable
        isListComplete = (stored == nil || list?.unreadable.isEmpty == true) && !defaults.bool(forKey: Key.incomplete)
        pendingPrompt = Self.decode(OvernightCampPrompt.self, from: defaults, key: Key.prompt)
        // Absent on a phone that last ran an older version, whose unsynced zones
        // the first merge then keeps.
        var pending = Self.decode(ZoneSync.self, from: defaults, key: Key.pending) ?? ZoneSync()
        pending.recordLoss(ofChangesMissingFrom: readable, names: list?.unreadableNames ?? [:])
        self.pending = pending
        Task { await sync() }
    }

    var isSyncing: Bool { syncTask != nil }
    /// Zones added, changed or deleted here that the server has not confirmed.
    var pendingChangeCount: Int { pending.pendingCount }

    /// Nil while the phone has every zone it was given.
    var gap: Gap? {
        if !isListComplete, zonesURL != nil { return .unread }
        if !isListComplete || pending.lost != nil { return .lost(pending.lost ?? []) }
        return nil
    }

    /// Until the phone has every zone, tracking stays off and `filter` drops
    /// every position.
    var areKnown: Bool { gap == nil }

    /// The capture filter: the zones, and those among them that drop
    /// positions even with a decoy.
    var filter: ZoneFilter { ZoneFilter(zones: zones, unconfirmed: unconfirmedIDs, isComplete: areKnown) }

    private var unconfirmedIDs: Set<String> {
        // What `pending` knows is about the server it last merged with. Before
        // the first merge, without an endpoint or after a change of endpoint,
        // nothing is known about the server that captures go to. After an
        // update of the app, nothing says how long the server has had each zone.
        guard let url = zonesURL, pending.serverURL == url.absoluteString, pending.recordsSettling else {
            return Set(zones.map(\.id))
        }
        return pending.unconfirmedIDs(now: now())
    }

    // MARK: Editing

    /// Saves a new zone. A zone with `wireProblems` is ignored: the server
    /// would refuse the list with it, and every later upload of the list.
    func add(_ zone: PrivacyZone) {
        guard zone.wireProblems.isEmpty else { return }
        pending.recordSave(of: zone, replacing: nil)
        zones.append(zone)
        persist()
        Task { await sync() }
    }

    /// Saves a changed zone, with the same check as `add`.
    func update(_ zone: PrivacyZone) {
        guard zone.wireProblems.isEmpty,
              let index = zones.firstIndex(where: { $0.id == zone.id }), zones[index] != zone else { return }
        pending.recordSave(of: zone, replacing: zones[index])
        zones[index] = zone
        persist()
        Task { await sync() }
    }

    /// Saves the result of the editor, which opened with `opened`. The parts
    /// the editor left alone take their current value, so a change that synced
    /// while it was open is kept. A zone deleted elsewhere in the meantime
    /// comes back when the editor changed it, as a zone changed here does in a
    /// merge, and stays deleted otherwise.
    func update(_ edited: PrivacyZone, openedWith opened: PrivacyZone) {
        guard let current = zones.first(where: { $0.id == edited.id }) else {
            if edited != opened { add(edited) }
            return
        }
        update(edited.rebased(from: opened, onto: current))
    }

    func remove(_ zone: PrivacyZone) {
        pending.recordDeletion(of: zone.id)
        zones.removeAll { $0.id == zone.id }
        persist()
        Task { await sync() }
    }

    /// The owner has checked the list, and it has every zone. Until a sync has
    /// brought the server's list there is nothing to check.
    func confirmList() {
        guard case .lost = gap else { return }
        isListComplete = true
        pending.forgetLosses()
        persist()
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
        // Never prompt for a spot already covered by a zone. Inside a zone with
        // a decoy, accepting would add a zone without one on top, and positions
        // there would stop being recorded.
        guard !filter.covers(lat: coordinate.latitude, lon: coordinate.longitude) else { return }
        pendingPrompt = OvernightCampPrompt(lat: coordinate.latitude,
                                            lon: coordinate.longitude,
                                            locality: locality,
                                            detectedAt: now())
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

    /// Fetch, merge and upload. One sync runs at a time, and a caller that finds
    /// one running waits for it: a fetch that overlapped an upload could bring
    /// back the list from before that upload.
    func sync() async {
        if let syncTask { return await syncTask.value }
        guard let url = zonesURL else { return }
        let task = Task {
            defer { syncTask = nil }
            do {
                try await runSync(at: url)
            } catch {
                lastSyncError = error.localizedDescription
            }
        }
        syncTask = task
        await task.value
    }

    private func runSync(at url: URL) async throws {
        for _ in 0..<Self.maxRounds {
            let server = try await fetch(from: url)
            zones = pending.merge(server: server.zones, unreadable: server.unreadableIDs,
                                  version: server.version, from: url.absoluteString, into: zones,
                                  isComplete: isListComplete, now: now())
            if server.unreadable.isEmpty { isListComplete = true }
            persist()
            if pending.pendingCount > 0 { try await push(to: url, keeping: server.unreadable) }
            // Still pending after a conflict, or after an edit made during the upload.
            guard pending.pendingCount == 0 else { continue }

            lastSyncedAt = now()
            lastSyncError = server.skipped == 0
                ? nil
                : "\(server.skipped) server zone(s) not understood by this app version were kept server-side only"
            return
        }
        throw SyncError.conflict
    }

    private func fetch(from url: URL) async throws -> ParsedZoneList {
        let (data, response) = try await transport(request(url: url, method: "GET"))
        try Self.check(response, data)
        // An unreadable list surfaces as an error instead of leaving a stale copy
        // that looks synced (JULY4 report S1).
        guard let parsed = Self.parseZoneList(data) else { throw SyncError.unreadableList }
        return parsed
    }

    /// PUT the full list, guarded by the version just fetched (If-Match). When
    /// another device changed the list in between, everything stays pending.
    private func push(to url: URL, keeping unreadable: [JSONValue]) async throws {
        var putRequest = request(url: url, method: "PUT")
        putRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let version = pending.version {
            putRequest.setValue(String(version), forHTTPHeaderField: "If-Match")
        }
        let unreadableIDs = Set(unreadable.compactMap(ParsedZoneList.id(of:)))
        let pushed = zones.filter { !unreadableIDs.contains($0.id) }
        putRequest.httpBody = Self.pushBody(for: pushed, keeping: unreadable)
        let (data, response) = try await transport(putRequest)
        if (response as? HTTPURLResponse)?.statusCode == 409 { return }
        try Self.check(response, data)
        pending.acknowledge(pushed: pushed, version: Self.parseZoneList(data)?.version, local: zones, now: now())
        persist()
    }

    private enum SyncError: LocalizedError {
        /// The status, and the `error` field of the reply when it has one.
        case http(Int, String?)
        case unreadableList
        case conflict

        var errorDescription: String? {
            switch self {
            case .http(let status, let reason?): return "HTTP \(status): \(reason)"
            case .http(let status, nil): return "HTTP \(status)"
            case .unreadableList: return "unreadable server zone list — keeping the local copy"
            case .conflict: return "the zone list kept changing on the server"
            }
        }
    }

    private static func check(_ response: URLResponse, _ data: Data) throws {
        struct Refusal: Decodable { let error: String }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            throw SyncError.http(status, try? JSONDecoder().decode(Refusal.self, from: data).error)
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

    /// A parsed zone list, from the server or from this phone: the zones this
    /// app version understands, the rest as raw JSON so an upload can return
    /// them untouched, and the server's list version (nil from pre-version
    /// servers).
    struct ParsedZoneList: Equatable {
        let zones: [PrivacyZone]
        let version: Int?
        let unreadable: [JSONValue]

        var skipped: Int { unreadable.count }
        var unreadableIDs: Set<String> { Set(unreadable.compactMap(Self.id(of:))) }
        /// The names of the zones in `unreadable` by id, where both can be read.
        var unreadableNames: [String: String] {
            unreadable.reduce(into: [:]) { names, raw in
                if let id = Self.id(of: raw) { names[id] = Self.string("name", of: raw) }
            }
        }

        static func id(of raw: JSONValue) -> String? { string("id", of: raw) }

        private static func string(_ key: String, of raw: JSONValue) -> String? {
            guard case .object(let fields) = raw, case .string(let value)? = fields[key] else { return nil }
            return value
        }
    }

    /// Decodes each zone independently so one unfamiliar zone (new fields,
    /// new kind, odd id) can't nil the WHOLE list (JULY4 report S1).
    private enum FailableZone: Decodable {
        case readable(PrivacyZone)
        case unreadable(JSONValue)

        init(from decoder: Decoder) throws {
            if let zone = try? PrivacyZone(from: decoder) {
                self = .readable(zone)
            } else {
                self = .unreadable(try JSONValue(from: decoder))
            }
        }
    }

    /// Accept `{"zones": […], "version": n}` (current server), or a bare
    /// array (pre-version servers, and the list this phone stores).
    nonisolated static func parseZoneList(_ data: Data) -> ParsedZoneList? {
        struct Wrapped: Decodable {
            let zones: [FailableZone]
            let version: Int?
        }
        func list(_ entries: [FailableZone], version: Int?) -> ParsedZoneList {
            ParsedZoneList(
                zones: entries.compactMap { if case .readable(let zone) = $0 { zone } else { nil } },
                version: version,
                unreadable: entries.compactMap { if case .unreadable(let raw) = $0 { raw } else { nil } })
        }
        let decoder = JSONDecoder()
        if let wrapped = try? decoder.decode(Wrapped.self, from: data) {
            return list(wrapped.zones, version: wrapped.version)
        }
        if let bare = try? decoder.decode([FailableZone].self, from: data) {
            return list(bare, version: nil)
        }
        return nil
    }

    /// The server contract is `{zones: [...]}` — zoneListSchema rejects a
    /// bare array with a 400.
    nonisolated static func pushBody(for zones: [PrivacyZone], keeping unreadable: [JSONValue] = []) -> Data? {
        enum Entry: Encodable {
            case zone(PrivacyZone)
            case raw(JSONValue)

            func encode(to encoder: Encoder) throws {
                switch self {
                case .zone(let zone): try zone.encode(to: encoder)
                case .raw(let value): try value.encode(to: encoder)
                }
            }
        }
        struct Body: Encodable { let zones: [Entry] }
        return try? JSONEncoder().encode(Body(zones: zones.map(Entry.zone) + unreadable.map(Entry.raw)))
    }

    // MARK: Persistence

    private func persist() {
        defaults.set(!isListComplete, forKey: Key.incomplete)
        // Pending changes first: a zone whose change went unrecorded could be
        // dropped by the next merge.
        Self.encode(pending, to: defaults, key: Key.pending)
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
        static let incomplete = "privacyZones.incomplete"
        static let prompt = "privacyZones.pendingPrompt"
        static let pending = "privacyZones.sync"
    }
}
