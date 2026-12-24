import Foundation

/// A run of location-stream fixes rendered as one Outbox row
/// ("Location stream · 47 fixes · 1:26–1:41 PM", PRD §4.2).
struct StreamSessionGroup: Identifiable {
    let id: String
    /// Fixes in the order they appear in the Outbox list (newest first).
    let events: [Event]
    /// Worst delivery status across the session, for the row badge.
    let aggregateStatus: EventStatus

    init(id: String, events: [Event]) {
        self.init(id: id, events: events, aggregateStatus: Self.worstStatus(of: events))
    }

    init(id: String, events: [Event], aggregateStatus: EventStatus) {
        self.id = id
        self.events = events
        self.aggregateStatus = aggregateStatus
    }

    /// Fixes in capture order (oldest first) — what maps and stats want.
    var chronological: [Event] { events.reversed() }

    var startedAt: Date { events.last?.createdAt ?? .distantPast }
    var endedAt: Date { events.first?.createdAt ?? .distantPast }

    private static func worstStatus(of events: [Event]) -> EventStatus {
        let statuses = Set(events.map(\.status))
        return [.failed, .sending, .pending].first(where: statuses.contains) ?? .sent
    }

    var subtitle: String {
        let start = startedAt.formatted(date: .omitted, time: .shortened)
        let end = endedAt.formatted(date: .omitted, time: .shortened)
        return "\(events.count) fixes · \(start)–\(end)"
    }
}

/// One Outbox row: a single event or a collapsed stream session.
enum OutboxRow: Identifiable {
    case single(Event)
    case session(StreamSessionGroup)

    var id: String {
        switch self {
        case .single(let event): return event.id.uuidString
        case .session(let session): return session.id
        }
    }
}

/// Splits one trip's (already session-collapsed) rows into unsent work and
/// sent history (PRD §4.1: unsent stays prominent, sent tucks into collapsed
/// sections), and lists the events behind a row.
enum OutboxSectioning {
    /// Row-level delivery status: a single event's own status, or a session's
    /// worst-of aggregate.
    static func status(of row: OutboxRow) -> EventStatus {
        switch row {
        case .single(let event): return event.status
        case .session(let session): return session.aggregateStatus
        }
    }

    /// Order-preserving split: rows still in flight (pending/sending/failed —
    /// including partially-sent sessions) vs fully sent history. The rows of
    /// a deleted trip are all history, because none of them is sent any more.
    static func partition(_ rows: [OutboxRow], tripDeleted: Bool = false) -> (active: [OutboxRow], sent: [OutboxRow]) {
        guard !tripDeleted else { return ([], rows) }
        var active: [OutboxRow] = []
        var sent: [OutboxRow] = []
        for row in rows {
            if status(of: row) == .sent { sent.append(row) } else { active.append(row) }
        }
        return (active, sent)
    }

    /// The events behind one row — a session expands to every fix.
    static func events(of row: OutboxRow) -> [Event] {
        switch row {
        case .single(let event): return [event]
        case .session(let session): return session.events
        }
    }

    /// Events (not rows) behind a section — "Sent · N" counts every fix.
    static func eventCount(of rows: [OutboxRow]) -> Int {
        rows.reduce(0) { count, row in
            switch row {
            case .single: return count + 1
            case .session(let session): return count + session.events.count
            }
        }
    }
}

/// Where the Outbox lists each event. A deleted trip lists its unsent edits
/// and deletions with its other events, and none of its events counts as
/// pending. The deletion of the trip itself stands with the other edits and
/// deletions, because it goes out.
enum OutboxContents {
    /// Every event except edits and deletions, which only a deleted trip's
    /// section lists, while they are unsent.
    static func captures(in events: [Event], deletedTrips: Set<UUID>) -> [Event] {
        events.filter { !$0.type.isChange || (staysHere($0, deletedTrips) && $0.status != .sent) }
    }

    /// Edits and deletions the server does not have yet, for the "Edits and
    /// deletions" section. Delivered ones are done and not listed.
    static func changes(in events: [Event], deletedTrips: Set<UUID>) -> [Event] {
        events.filter { $0.type.isChange && $0.status != .sent && !staysHere($0, deletedTrips) }
    }

    /// Pending and failed events, which "Send all" sends.
    static func pendingCount(in events: [Event], deletedTrips: Set<UUID>) -> Int {
        events.filter {
            ($0.status == .pending || $0.status == .failed) && !staysHere($0, deletedTrips)
                && $0.tripDeletionState != .refused
        }.count
    }

    /// `TripManager.keepsHere` for a given set of deleted trips.
    private static func staysHere(_ event: Event, _ deletedTrips: Set<UUID>) -> Bool {
        event.type != .tripDelete && (event.tripId.map(deletedTrips.contains) ?? false)
    }
}

/// What the Outbox lists, worked out once from the events on the phone.
struct OutboxListing {
    /// The rows of one trip, or of the events without a trip, with contiguous
    /// stream fixes collapsed into session rows (PRD §4.2).
    struct TripGroup: Identifiable {
        let tripId: UUID?
        /// Rows still in flight (pending/sending/failed).
        let active: [OutboxRow]
        /// Fully sent rows, tucked into a collapsed section, or every row of a
        /// trip marked deleted.
        let sent: [OutboxRow]

        var id: String { tripId?.uuidString ?? "untripped" }
    }

    let changes: [Event]
    /// The trip with the newest event first.
    let groups: [TripGroup]
    let pendingCount: Int
    /// Every trip that an event names.
    let tripIDs: Set<UUID>

    var isEmpty: Bool { changes.isEmpty && groups.isEmpty }

    /// `events` are all events on the phone, newest first.
    init(events: [Event], deletedTrips: Set<UUID>) {
        changes = OutboxContents.changes(in: events, deletedTrips: deletedTrips)
        pendingCount = OutboxContents.pendingCount(in: events, deletedTrips: deletedTrips)
        tripIDs = Set(events.compactMap(\.tripId))

        var order: [UUID?] = []
        var byTrip: [UUID?: [Event]] = [:]
        for event in OutboxContents.captures(in: events, deletedTrips: deletedTrips) {
            let tripId = event.tripId
            if byTrip[tripId] == nil { order.append(tripId) }
            byTrip[tripId, default: []].append(event)
        }
        groups = order.map { tripId in
            let rows = OutboxSectioning.partition(OutboxGrouping.rows(for: byTrip[tripId] ?? []),
                                                  tripDeleted: tripId.map(deletedTrips.contains) ?? false)
            return TripGroup(tripId: tripId, active: rows.active, sent: rows.sent)
        }
    }
}

enum OutboxGrouping {
    /// Collapse contiguous `locationStream` fixes into session rows.
    ///
    /// Fixes stamped with a `streamSessionId` group by that id; unstamped legacy
    /// fixes group by adjacency in the (newest-first) list. Any other event type
    /// breaks a run.
    static func rows(for events: [Event]) -> [OutboxRow] {
        var rows: [OutboxRow] = []
        var run: [Event] = []

        func closeRun() {
            guard let oldest = run.last else { return }
            if run.count == 1 {
                rows.append(.single(oldest))
            } else {
                // A note between the fixes of a session splits it into several rows, so
                // each goes by its oldest fix, which stays as later ones join.
                rows.append(.session(StreamSessionGroup(id: "run-\(oldest.id.uuidString)", events: run)))
            }
            run = []
        }

        for event in events {
            guard event.type == .locationStream else {
                closeRun()
                rows.append(.single(event))
                continue
            }
            if let last = run.last, last.streamSessionId != event.streamSessionId {
                closeRun()
            }
            run.append(event)
        }
        closeRun()
        return rows
    }
}
