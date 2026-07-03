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
