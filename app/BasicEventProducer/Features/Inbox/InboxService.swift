import Foundation
import Observation

/// One consumed envelope from `GET /v1/consume` (canonical PRD §3.2 shape).
struct InboxItem: Codable, Identifiable, Equatable {
    let eventId: String
    let type: String
    let createdAt: String?
    let text: String?
    let meta: [String: JSONValue]?
    let receivedAt: Date
    /// When the item was marked read (PRD §4.5); nil = still in "New".
    /// Optional so pre-readAt `inbox.json` archives keep decoding.
    var readAt: Date? = nil

    var id: String { eventId }
    var isBotReply: Bool { type == "bot_reply" }

    /// `meta.replyTo` — the eventId of the question a bot_reply answers.
    var replyTo: String? {
        if case .string(let value)? = meta?["replyTo"] { return value }
        return nil
    }

    var createdAtDate: Date? {
        guard let createdAt else { return nil }
        return Formatters.iso8601.date(from: createdAt)
    }
}

/// The consume / pull side (PRD §4.5): polls
/// `GET <consume>?cursor=<ulid>&limit=50` → `{items: [envelope…], nextCursor}`,
/// persists the cursor and items, and tracks an unread count for the tab badge.
///
/// Poll triggers: app foreground, shortly after each successful send, and every
/// 2 minutes while a trip is active.
@MainActor
@Observable
final class InboxService {
    @ObservationIgnored private let settings: AppSettings
    @ObservationIgnored private let trips: TripManager

    /// Consumed items in arrival order (oldest first); views usually reverse.
    private(set) var items: [InboxItem] = []
    var isFetching = false
    var lastError: String?
    var lastFetched: Date?

    @ObservationIgnored private var cursor: String?
    @ObservationIgnored private var pollSoonTask: Task<Void, Never>?
    @ObservationIgnored private var periodicTask: Task<Void, Never>?
    @ObservationIgnored private let defaults: UserDefaults

    /// Cap on retained items so the on-disk archive stays small.
    private static let maxStoredItems = 500
    private static let pollLimit = 50
    private static let tripPollInterval: Duration = .seconds(120)

    init(settings: AppSettings, trips: TripManager, defaults: UserDefaults = .standard) {
        self.settings = settings
        self.trips = trips
        self.defaults = defaults
        cursor = defaults.string(forKey: Key.cursor)
        items = Self.loadItems()
        migrateLegacyUnreadCounter()
        startPeriodicPolling()
    }

    var hasEndpoint: Bool { settings.consumeURL != nil }

    /// Tab-badge count — items not yet marked read (PRD §4.5).
    var unreadCount: Int { InboxReadState.unreadCount(items) }

    // MARK: Polling

    func poll() async {
        guard let base = settings.consumeURL else {
            lastError = "No consume endpoint configured."
            return
        }
        guard !isFetching else { return }
        isFetching = true
        lastError = nil
        defer { isFetching = false }

        var components = URLComponents(url: base, resolvingAgainstBaseURL: false)
        var query = components?.queryItems ?? []
        if let cursor { query.append(URLQueryItem(name: "cursor", value: cursor)) }
        query.append(URLQueryItem(name: "limit", value: "\(Self.pollLimit)"))
        components?.queryItems = query
        guard let url = components?.url else {
            lastError = "Invalid consume URL."
            return
        }

        var request = URLRequest(url: url)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if !settings.authToken.isEmpty {
            request.setValue("Bearer \(settings.authToken)", forHTTPHeaderField: "Authorization")
        }

        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            guard let http = response as? HTTPURLResponse else { lastError = "Unexpected response"; return }
            guard (200..<300).contains(http.statusCode) else { lastError = "HTTP \(http.statusCode)"; return }
            ingest(data)
            lastFetched = Date()
        } catch {
            lastError = error.localizedDescription
        }
    }

    /// Coalesced near-term poll — used after successful sends so a bot reply
    /// shows up without waiting for the next timer tick.
    func pollSoon() {
        guard hasEndpoint, pollSoonTask == nil else { return }
        pollSoonTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(2))
            await self?.poll()
            self?.pollSoonTask = nil
        }
    }

    // MARK: Read state (PRD §4.5)

    /// Called when the Inbox tab stops being visible: everything the user had
    /// in front of them is stamped read and renders in "Earlier" next visit.
    func markVisibleRead(now: Date = Date()) {
        let stamped = InboxReadState.markingAllRead(items, at: now)
        guard stamped != items else { return }
        items = stamped
        Self.saveItems(items)
    }

    /// Swipe "Archive": stamp read immediately — the item drops to "Earlier".
    func archive(_ item: InboxItem, now: Date = Date()) {
        items = InboxReadState.markingRead(items, id: item.id, at: now)
        Self.saveItems(items)
    }

    /// Swipe "Delete": local-only removal — bot replies stay archived
    /// server-side (Kafka → S3), so nothing is lost.
    func remove(_ item: InboxItem) {
        items = InboxReadState.removing(items, id: item.id)
        Self.saveItems(items)
    }

    /// One-time upgrade from the pre-readAt single counter: keep the newest
    /// `unreadCount` items unread, stamp the rest, drop the legacy key.
    private func migrateLegacyUnreadCounter() {
        guard defaults.object(forKey: Key.legacyUnread) != nil else { return }
        let legacy = defaults.integer(forKey: Key.legacyUnread)
        items = InboxReadState.migratingLegacyUnread(items, legacyUnreadCount: legacy, at: Date())
        defaults.removeObject(forKey: Key.legacyUnread)
        Self.saveItems(items)
    }

    private func startPeriodicPolling() {
        periodicTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: Self.tripPollInterval)
                guard let self else { return }
                if self.trips.hasActiveTrip, self.hasEndpoint {
                    await self.poll()
                }
            }
        }
    }

    // MARK: Parsing & persistence

    private func ingest(_ data: Data) {
        guard let response = Self.parse(data) else {
            lastError = "Unrecognized consume payload."
            return
        }
        let known = Set(items.map(\.id))
        let fresh = response.items.filter { !known.contains($0.id) }
        if !fresh.isEmpty {
            items.append(contentsOf: fresh)
            if items.count > Self.maxStoredItems {
                items.removeFirst(items.count - Self.maxStoredItems)
            }
            Self.saveItems(items)
        }
        if let next = response.nextCursor, !next.isEmpty {
            cursor = next
            defaults.set(next, forKey: Key.cursor)
        }
    }

    /// Canonical `{items, nextCursor}`; a bare JSON array is tolerated for the
    /// local mock server.
    static func parse(_ data: Data, now: Date = Date()) -> (items: [InboxItem], nextCursor: String?)? {
        struct Wire: Decodable {
            let items: [WireEnvelope]
            let nextCursor: String?
        }
        let decoder = JSONDecoder()
        if let wire = try? decoder.decode(Wire.self, from: data) {
            return (wire.items.compactMap { $0.item(receivedAt: now) }, wire.nextCursor)
        }
        if let array = try? decoder.decode([WireEnvelope].self, from: data) {
            return (array.compactMap { $0.item(receivedAt: now) }, nil)
        }
        return nil
    }

    private struct WireEnvelope: Decodable {
        let eventId: String?
        let type: String?
        let createdAt: String?
        let text: String?
        let meta: [String: JSONValue]?

        func item(receivedAt: Date) -> InboxItem? {
            guard let eventId, let type else { return nil }
            return InboxItem(eventId: eventId, type: type, createdAt: createdAt,
                             text: text, meta: meta, receivedAt: receivedAt)
        }
    }

    private static var archiveURL: URL {
        let base = (try? FileManager.default.url(for: .applicationSupportDirectory,
                                                 in: .userDomainMask,
                                                 appropriateFor: nil,
                                                 create: true)) ?? URL.temporaryDirectory
        return base.appendingPathComponent("inbox.json")
    }

    private static func loadItems() -> [InboxItem] {
        guard let data = try? Data(contentsOf: archiveURL) else { return [] }
        return (try? JSONDecoder().decode([InboxItem].self, from: data)) ?? []
    }

    private static func saveItems(_ items: [InboxItem]) {
        guard let data = try? JSONEncoder().encode(items) else { return }
        try? data.write(to: archiveURL, options: .atomic)
    }

    private enum Key {
        static let cursor = "inbox.cursor"
        /// Pre-readAt single counter — read once for migration, then removed.
        static let legacyUnread = "inbox.unreadCount"
    }
}
