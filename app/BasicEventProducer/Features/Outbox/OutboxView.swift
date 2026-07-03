import SwiftUI
import SwiftData

/// The local outbox: every captured event grouped by trip, its delivery status,
/// and a way to retry.
struct OutboxView: View {
    @Environment(EventStore.self) private var store
    @Environment(EventProducer.self) private var producer
    @Environment(TripManager.self) private var trips
    @Query(sort: \Event.createdAt, order: .reverse) private var events: [Event]

    var body: some View {
        NavigationStack {
            Group {
                if events.isEmpty {
                    ContentUnavailableView(
                        "No events yet",
                        systemImage: "tray",
                        description: Text("Captured events appear here and are pushed to your endpoint — or kept locally until you configure one.")
                    )
                } else {
                    List {
                        TripStatusSection()

                        ForEach(tripGroups) { group in
                            Section(group.title) {
                                ForEach(group.rows) { row in
                                    switch row {
                                    case .single(let event):
                                        NavigationLink { EventDetailView(event: event) } label: {
                                            EventRow(event: event)
                                        }
                                    case .session(let session):
                                        NavigationLink { StreamSessionDetailView(session: session) } label: {
                                            StreamSessionRow(session: session)
                                        }
                                    }
                                }
                                .onDelete { offsets in
                                    for index in offsets {
                                        switch group.rows[index] {
                                        case .single(let event): store.delete(event)
                                        case .session(let session):
                                            for fix in session.events { store.delete(fix) }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            .navigationTitle("Outbox")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    if pendingCount > 0 {
                        Text("\(pendingCount) pending")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(action: { Task { await producer.flushPending() } }) {
                        if producer.isFlushing {
                            ProgressView()
                        } else {
                            Label("Send all", systemImage: "paperplane.fill")
                        }
                    }
                    .disabled(producer.isFlushing || pendingCount == 0)
                }
            }
        }
    }

    private var pendingCount: Int {
        events.filter { $0.status == .pending || $0.status == .failed }.count
    }

    // MARK: Trip grouping (PRD §4.1)

    private struct TripGroup: Identifiable {
        let id: String
        let title: String
        let rows: [OutboxRow]
    }

    /// Events grouped by tripId (newest trip first), "Untripped" for the rest,
    /// with contiguous stream fixes collapsed into session rows (PRD §4.2).
    private var tripGroups: [TripGroup] {
        var order: [UUID?] = []
        var byTrip: [UUID?: [Event]] = [:]
        for event in events {
            if byTrip[event.tripId] == nil { order.append(event.tripId) }
            byTrip[event.tripId, default: []].append(event)
        }
        return order.map { tripId in
            TripGroup(id: tripId?.uuidString ?? "untripped",
                      title: title(for: tripId),
                      rows: OutboxGrouping.rows(for: byTrip[tripId] ?? []))
        }
    }

    private func title(for tripId: UUID?) -> String {
        guard let tripId else { return "Untripped" }
        return trips.name(for: tripId) ?? "Trip \(tripId.uuidString.prefix(8).lowercased())"
    }
}

struct EventRow: View {
    let event: Event

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: event.type.systemImage)
                .foregroundStyle(.tint)
                .frame(width: 26)
            VStack(alignment: .leading, spacing: 2) {
                Text(event.type.label).font(.subheadline).fontWeight(.medium)
                Text(subtitle).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer(minLength: 8)
            StatusBadge(status: event.status)
        }
    }

    private var subtitle: String {
        if let text = event.text, !text.isEmpty { return text }
        if event.hasBlob { return "\(event.blobMIMEType ?? "binary") • \(Formatters.byteCount(event.blobByteCount))" }
        return event.createdAt.formatted(date: .abbreviated, time: .shortened)
    }
}

/// A collapsed location-stream session ("Location stream · 47 fixes · 1:26–1:41 PM").
struct StreamSessionRow: View {
    let session: StreamSessionGroup

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: EventType.locationStream.systemImage)
                .foregroundStyle(.tint)
                .frame(width: 26)
            VStack(alignment: .leading, spacing: 2) {
                Text("Location stream").font(.subheadline).fontWeight(.medium)
                Text(session.subtitle).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer(minLength: 8)
            StatusBadge(status: session.aggregateStatus)
        }
    }
}

struct StatusBadge: View {
    let status: EventStatus

    var body: some View {
        Image(systemName: status.systemImage)
            .foregroundStyle(color)
            .accessibilityLabel(status.label)
    }

    private var color: Color {
        switch status {
        case .sent: return .green
        case .failed: return .red
        case .sending: return .blue
        case .pending: return .orange
        }
    }
}
