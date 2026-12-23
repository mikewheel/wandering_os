import SwiftUI

/// The Inbox (PRD §4.5): consumed envelopes, with `bot_reply` rendered as
/// chat-style cards (question excerpt above the reply). Tapping a reply opens
/// the source event when it exists in the local store.
///
/// Two-stage read UX: unread items sit in "New" and stay there while you look
/// at them; leaving the tab stamps them read (`RootView` calls
/// `markVisibleRead`), and on the next visit they render in the collapsed
/// "Earlier" section. Swipe: Archive (read now) / Delete (local-only).
struct InboxView: View {
    @Environment(InboxService.self) private var inbox
    @Environment(EventStore.self) private var store
    @Environment(TripStateService.self) private var tripState
    /// "Earlier" starts collapsed on every visit — deliberately not persisted.
    @State private var earlierExpanded = false

    var body: some View {
        NavigationStack {
            Group {
                if !inbox.hasEndpoint {
                    ContentUnavailableView(
                        "No consume endpoint",
                        systemImage: "tray.and.arrow.down",
                        description: Text("Set a consume (pull) URL in Settings to fetch incoming events.")
                    )
                } else if inbox.items.isEmpty {
                    ContentUnavailableView(
                        "Inbox empty",
                        systemImage: "tray",
                        description: Text(inbox.lastError.map { "Last fetch: \($0)" } ?? "Bot replies and other incoming events appear here.")
                    )
                } else {
                    inboxList
                }
            }
            .navigationTitle("Inbox")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(action: { Task { await inbox.poll() } }) {
                        if inbox.isFetching { ProgressView() }
                        else { Label("Fetch", systemImage: "arrow.down.circle") }
                    }
                    .disabled(inbox.isFetching || !inbox.hasEndpoint)
                }
            }
            .task { if inbox.hasEndpoint { await inbox.poll() } }
        }
        // TabView keeps tab content (and its @State) alive across switches,
        // so re-collapse explicitly: this onAppear sits on the tab's root
        // NavigationStack — it fires on every tab re-selection but NOT on
        // pushes within the stack, so drilling into a reply keeps the
        // expansion and only a fresh visit starts collapsed (PRD §4.5).
        .onAppear { earlierExpanded = false }
        // Once per launch for each trip, so the replies about a trip deleted on another device leave.
        .task(id: replyTrips) { await tripState.checkPastTrips(replyTrips) }
    }

    private var replyTrips: Set<UUID> { Set(inbox.items.compactMap(\.tripId)) }

    private var newItems: [InboxItem] { InboxReadState.newItems(inbox.items) }
    private var earlierItems: [InboxItem] { InboxReadState.earlierItems(inbox.items) }

    private var inboxList: some View {
        List {
            if !newItems.isEmpty {
                Section {
                    ForEach(newItems) { item in
                        itemRow(for: item)
                            .swipeActions(edge: .leading) {
                                Button("Archive", systemImage: "archivebox") {
                                    withAnimation { inbox.archive(item) }
                                }
                                .tint(.indigo)
                            }
                            .swipeActions(edge: .trailing) {
                                Button("Delete", systemImage: "trash", role: .destructive) {
                                    withAnimation { inbox.remove(item) }
                                }
                            }
                    }
                } header: {
                    Text("New")
                } footer: {
                    if earlierItems.isEmpty { listFooter }
                }
            }

            if !earlierItems.isEmpty {
                Section {
                    if earlierExpanded {
                        ForEach(earlierItems) { item in
                            itemRow(for: item)
                                .swipeActions(edge: .trailing) {
                                    Button("Delete", systemImage: "trash", role: .destructive) {
                                        withAnimation { inbox.remove(item) }
                                    }
                                }
                        }
                    }
                } header: {
                    Button {
                        withAnimation { earlierExpanded.toggle() }
                    } label: {
                        HStack(spacing: 6) {
                            Text("Earlier · \(earlierItems.count)")
                            Image(systemName: "chevron.right")
                                .font(.caption2.weight(.semibold))
                                .rotationEffect(.degrees(earlierExpanded ? 90 : 0))
                        }
                    }
                    .buttonStyle(.plain)
                } footer: {
                    listFooter
                }
            }
        }
        .refreshable { await inbox.poll() }
    }

    /// Bottom-of-list footer: delete-is-local-only note + last fetch time.
    private var listFooter: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Deleting only removes items from this phone — bot replies are archived server-side.")
            if let fetched = inbox.lastFetched {
                Text("Fetched \(fetched.formatted(date: .omitted, time: .standard))")
            }
        }
    }

    @ViewBuilder private func itemRow(for item: InboxItem) -> some View {
        if item.isBotReply {
            botReplyCard(for: item)
        } else {
            genericRow(for: item)
        }
    }

    /// Chat card: question excerpt (via `meta.replyTo` lookup) above the reply.
    @ViewBuilder private func botReplyCard(for item: InboxItem) -> some View {
        let source = sourceEvent(for: item)
        NavigationLink {
            if let source {
                EventDetailView(event: source)
            } else {
                InboxItemDetailView(item: item)
            }
        } label: {
            VStack(alignment: .leading, spacing: 8) {
                if let question = source?.text, !question.isEmpty {
                    Text("“\(question)”")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "sparkles")
                        .foregroundStyle(.green)
                    Text(item.text ?? "(empty reply)")
                        .font(.callout)
                }
                Text(timestamp(for: item))
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
            .padding(.vertical, 4)
        }
    }

    @ViewBuilder private func genericRow(for item: InboxItem) -> some View {
        NavigationLink { InboxItemDetailView(item: item) } label: {
            VStack(alignment: .leading, spacing: 2) {
                Text(item.type).font(.caption).foregroundStyle(.secondary)
                Text(item.text ?? item.eventId).lineLimit(2)
            }
        }
    }

    /// The local outbox event a bot_reply answers, when we still have it.
    private func sourceEvent(for item: InboxItem) -> Event? {
        item.questionID.flatMap(store.event(withId:))
    }

    private func timestamp(for item: InboxItem) -> String {
        (item.createdAtDate ?? item.receivedAt).formatted(date: .abbreviated, time: .shortened)
    }
}

/// Raw envelope view for items with no richer rendering.
struct InboxItemDetailView: View {
    let item: InboxItem

    var body: some View {
        List {
            Section("Envelope") {
                LabeledContent("Type", value: item.type)
                LabeledContent("Event ID", value: item.eventId)
                if let createdAt = item.createdAtDate {
                    LabeledContent("Created", value: createdAt.formatted(date: .abbreviated, time: .standard))
                }
            }
            if let text = item.text, !text.isEmpty {
                Section("Text") { Text(text).textSelection(.enabled) }
            }
            if let meta = item.meta, !meta.isEmpty {
                Section("Meta") {
                    Text(JSONValue.prettyJSON(meta))
                        .font(.system(.caption, design: .monospaced))
                        .textSelection(.enabled)
                }
            }
        }
        .navigationTitle(item.type)
        .navigationBarTitleDisplayMode(.inline)
    }
}
