import SwiftUI
import SwiftData

/// The local outbox: every captured event, its delivery status, and a way to retry.
struct OutboxView: View {
    @Environment(EventStore.self) private var store
    @Environment(EventProducer.self) private var producer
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
                        ForEach(events) { event in
                            NavigationLink { EventDetailView(event: event) } label: { EventRow(event: event) }
                        }
                        .onDelete { offsets in
                            for index in offsets { store.delete(events[index]) }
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
