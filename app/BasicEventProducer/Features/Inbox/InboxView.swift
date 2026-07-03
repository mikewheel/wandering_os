import SwiftUI

/// The Inbox: fetch incoming events from the consume endpoint.
struct InboxView: View {
    @Environment(InboxService.self) private var inbox
    @Environment(AppSettings.self) private var settings

    var body: some View {
        NavigationStack {
            Group {
                if !inbox.hasEndpoint {
                    ContentUnavailableView(
                        "No consume endpoint",
                        systemImage: "tray.and.arrow.down",
                        description: Text("Set a consume (pull) URL in Settings to fetch incoming events.")
                    )
                } else if inbox.messages.isEmpty {
                    ContentUnavailableView(
                        "Inbox empty",
                        systemImage: "tray",
                        description: Text(inbox.lastError.map { "Last fetch: \($0)" } ?? "Tap fetch to pull incoming events.")
                    )
                } else {
                    List {
                        Section {
                            ForEach(inbox.messages) { message in
                                NavigationLink { InboxMessageDetailView(message: message) } label: {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(message.id).font(.caption).foregroundStyle(.secondary)
                                        Text(message.preview).lineLimit(2)
                                    }
                                }
                            }
                        } footer: {
                            if let fetched = inbox.lastFetched {
                                Text("Fetched \(fetched.formatted(date: .omitted, time: .standard))")
                            }
                        }
                    }
                }
            }
            .navigationTitle("Inbox")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(action: { Task { await inbox.fetch() } }) {
                        if inbox.isFetching { ProgressView() }
                        else { Label("Fetch", systemImage: "arrow.down.circle") }
                    }
                    .disabled(inbox.isFetching || !inbox.hasEndpoint)
                }
            }
        }
    }
}

struct InboxMessageDetailView: View {
    let message: InboxMessage

    var body: some View {
        List {
            Section("Message") {
                Text(message.pretty)
                    .font(.system(.caption, design: .monospaced))
                    .textSelection(.enabled)
            }
        }
        .navigationTitle(message.id)
        .navigationBarTitleDisplayMode(.inline)
    }
}
