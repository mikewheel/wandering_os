import SwiftUI
import SwiftData

/// The local outbox: unsent work grouped by trip up top, sent history tucked
/// into collapsed per-trip "Sent · N" sections, and a way to retry (PRD §4.1).
struct OutboxView: View {
    @Environment(EventStore.self) private var store
    @Environment(EventProducer.self) private var producer
    @Environment(TripManager.self) private var trips
    @Query(sort: \Event.createdAt, order: .reverse) private var events: [Event]

    /// Sent sections the user opened this visit — collapsed by default,
    /// deliberately not persisted.
    @State private var expandedSent: Set<String> = []
    /// Events awaiting the delete confirmation.
    @State private var pendingDeletion: PendingDeletion?
    /// A sent section's events awaiting the batch "Clear sent" confirmation.
    @State private var pendingClear: [Event]?

    var body: some View {
        NavigationStack {
            Group {
                if captures.isEmpty, changes.isEmpty {
                    ContentUnavailableView(
                        "No events yet",
                        systemImage: "tray",
                        description: Text("Captured events appear here and are pushed to your endpoint — or kept locally until you configure one.")
                    )
                } else {
                    List {
                        TripStatusSection()

                        if !changes.isEmpty { changesSection }

                        // Unsent work first — what still needs attention.
                        ForEach(tripGroups) { group in
                            if !group.active.isEmpty {
                                Section(group.title) {
                                    ForEach(group.active) { row in
                                        rowLink(row)
                                    }
                                    .onDelete { offsets in
                                        pendingDeletion = PendingDeletion(
                                            OutboxSectioning.events(at: offsets, in: group.active))
                                    }
                                }
                            }
                        }

                        // Sent history, tucked away per trip.
                        ForEach(tripGroups) { group in
                            if !group.sent.isEmpty {
                                sentSection(for: group)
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
            .deleteConfirmation($pendingDeletion)
            // Clearing sent history is local-only — one confirm for the batch.
            .confirmationDialog(
                "Clear sent events?",
                isPresented: clearConfirmShown,
                titleVisibility: .visible,
                presenting: pendingClear
            ) { cleared in
                Button("Remove \(cleared.count) from phone", role: .destructive) {
                    for event in cleared { store.delete(event) }
                }
                Button("Cancel", role: .cancel) {}
            } message: { _ in
                Text("This clears them from this phone only. They stay on the published page and in the archive.")
            }
        }
        // TabView keeps tab content (and its @State) alive across switches,
        // so re-collapse explicitly: this onAppear sits on the tab's root
        // NavigationStack — it fires on every tab re-selection but NOT on
        // pushes within the stack, so opening a session detail keeps the
        // expansion and only a fresh visit starts collapsed (PRD §4.1).
        .onAppear { expandedSent = [] }
    }

    /// Everything except edits and deletions.
    private var captures: [Event] { events.filter { !$0.type.isRevision } }

    /// Edits and deletions the server does not have yet. Delivered ones are done and not listed.
    private var changes: [Event] { events.filter { $0.type.isRevision && $0.status != .sent } }

    private var changesSection: some View {
        Section("Edits and deletions") {
            ForEach(changes) { change in
                NavigationLink { EventDetailView(event: change) } label: { EventRow(event: change) }
            }
            .onDelete { offsets in pendingDeletion = PendingDeletion(offsets.map { changes[$0] }) }
        }
    }

    private var pendingCount: Int {
        events.filter { $0.status == .pending || $0.status == .failed }.count
    }

    private var clearConfirmShown: Binding<Bool> {
        Binding(get: { pendingClear != nil }, set: { if !$0 { pendingClear = nil } })
    }

    @ViewBuilder private func rowLink(_ row: OutboxRow) -> some View {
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

    /// A trip's sent history: collapsed by default behind a "Sent · N" header
    /// with a per-section "Clear sent" menu (PRD §4.1), which is local-only.
    @ViewBuilder private func sentSection(for group: TripGroup) -> some View {
        let isExpanded = expandedSent.contains(group.id)
        Section {
            if isExpanded {
                ForEach(group.sent) { row in
                    rowLink(row)
                        .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                            Button("Remove from phone") {
                                for event in OutboxSectioning.events(of: row) { store.delete(event) }
                            }
                            .tint(.gray)
                            if OutboxSectioning.events(of: row).allSatisfy(\.type.canDelete) {
                                Button("Delete everywhere") {
                                    pendingDeletion = PendingDeletion(OutboxSectioning.events(of: row))
                                }
                                .tint(.red)
                            }
                        }
                }
            }
        } header: {
            HStack {
                Button {
                    withAnimation {
                        if isExpanded { expandedSent.remove(group.id) }
                        else { expandedSent.insert(group.id) }
                    }
                } label: {
                    HStack(spacing: 6) {
                        Text("\(group.title) · Sent · \(OutboxSectioning.eventCount(of: group.sent))")
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .rotationEffect(.degrees(isExpanded ? 90 : 0))
                    }
                }
                .buttonStyle(.plain)
                Spacer()
                Menu {
                    Button("Clear sent", systemImage: "trash", role: .destructive) {
                        pendingClear = group.sent.flatMap(OutboxSectioning.events(of:))
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                        .accessibilityLabel("Sent section actions")
                }
            }
        } footer: {
            if isExpanded {
                Text("“Remove from phone” clears only the copy here. “Delete everywhere” also takes the event off the published page.")
            }
        }
    }

    // MARK: Trip grouping (PRD §4.1)

    private struct TripGroup: Identifiable {
        let id: String
        let title: String
        /// Rows still in flight (pending/sending/failed), session-collapsed.
        let active: [OutboxRow]
        /// Fully sent rows, tucked into a collapsed section.
        let sent: [OutboxRow]
    }

    /// Events grouped by tripId (newest trip first), "Untripped" for the rest,
    /// with contiguous stream fixes collapsed into session rows (PRD §4.2) and
    /// each trip's rows partitioned into unsent work vs sent history.
    private var tripGroups: [TripGroup] {
        var order: [UUID?] = []
        var byTrip: [UUID?: [Event]] = [:]
        for event in captures {
            if byTrip[event.tripId] == nil { order.append(event.tripId) }
            byTrip[event.tripId, default: []].append(event)
        }
        return order.map { tripId in
            let partition = OutboxSectioning.partition(OutboxGrouping.rows(for: byTrip[tripId] ?? []))
            return TripGroup(id: tripId?.uuidString ?? "untripped",
                             title: title(for: tripId),
                             active: partition.active,
                             sent: partition.sent)
        }
    }

    private func title(for tripId: UUID?) -> String {
        guard let tripId else { return "Untripped" }
        return trips.name(for: tripId) ?? "Trip \(tripId.uuidString.prefix(8).lowercased())"
    }
}

struct EventRow: View {
    @Environment(EventProducer.self) private var producer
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
        if let progress = producer.uploadProgress[event.id] { return progress.label }
        if let target = event.revisionSummary { return target }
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
