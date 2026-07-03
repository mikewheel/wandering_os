import SwiftUI

/// The Inbox (PRD §4.5): consumed envelopes, with `bot_reply` rendered as
/// chat-style cards (question excerpt above the reply). Tapping a reply opens
/// the source event when it exists in the local store.
struct InboxView: View {
    @Environment(InboxService.self) private var inbox
    @Environment(EventStore.self) private var store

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
                    List {
                        Section {
                            ForEach(inbox.items.reversed()) { item in
                                if item.isBotReply {
                                    botReplyCard(for: item)
                                } else {
                                    genericRow(for: item)
                                }
                            }
                        } footer: {
                            if let fetched = inbox.lastFetched {
                                Text("Fetched \(fetched.formatted(date: .omitted, time: .standard))")
                            }
                        }
                    }
                    .refreshable { await inbox.poll() }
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
            .onAppear { inbox.markAllRead() }
            .task { if inbox.hasEndpoint { await inbox.poll() } }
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
        guard let replyTo = item.replyTo, let uuid = UUID(uuidString: replyTo) else { return nil }
        return store.event(withId: uuid)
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
