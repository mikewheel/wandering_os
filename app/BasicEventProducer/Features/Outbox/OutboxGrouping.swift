import Foundation

/// A run of location-stream fixes rendered as one Outbox row
/// ("Location stream · 47 fixes · 1:26–1:41 PM", PRD §4.2).
struct StreamSessionGroup: Identifiable {
    let id: String
    /// Fixes in the order they appear in the Outbox list (newest first).
    let events: [Event]

    /// Fixes in capture order (oldest first) — what maps and stats want.
    var chronological: [Event] { events.reversed() }

    var startedAt: Date { events.last?.createdAt ?? .distantPast }
    var endedAt: Date { events.first?.createdAt ?? .distantPast }

    /// Worst delivery status across the session, for the row badge.
    var aggregateStatus: EventStatus {
        if events.contains(where: { $0.status == .failed }) { return .failed }
        if events.contains(where: { $0.status == .sending }) { return .sending }
        if events.contains(where: { $0.status == .pending }) { return .pending }
        return .sent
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
/// sent history, and maps `onDelete` offsets back to deletable events
/// (PRD §4.1: unsent stays prominent, sent tucks into collapsed sections).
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

    /// The events behind the rows at `offsets` — session rows expand to every
    /// fix. `offsets` must index the SAME array the section's `ForEach`
    /// renders, so the mapping stays aligned per section.
    static func events(at offsets: IndexSet, in rows: [OutboxRow]) -> [Event] {
        offsets.filter(rows.indices.contains).flatMap { events(of: rows[$0]) }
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
            guard !run.isEmpty else { return }
            if run.count == 1 {
                rows.append(.single(run[0]))
            } else {
                let id = run[0].streamSessionId?.uuidString ?? "run-\(run[0].id.uuidString)"
                rows.append(.session(StreamSessionGroup(id: id, events: run)))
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
