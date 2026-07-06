import SwiftUI

struct RootView: View {
    @Environment(InboxService.self) private var inbox
    @Environment(PrivacyZoneStore.self) private var zoneStore
    @Environment(\.scenePhase) private var scenePhase

    private enum Tab: Hashable { case capture, outbox, inbox, blog, settings }
    @State private var selection: Tab = .capture

    var body: some View {
        TabView(selection: $selection) {
            CaptureHomeView()
                .tabItem { Label("Capture", systemImage: "plus.circle") }
                .tag(Tab.capture)
            OutboxView()
                .tabItem { Label("Outbox", systemImage: "tray.full") }
                .tag(Tab.outbox)
            InboxView()
                .tabItem { Label("Inbox", systemImage: "tray.and.arrow.down") }
                .badge(inbox.unreadCount)
                .tag(Tab.inbox)
            BlogView()
                .tabItem { Label("Blog", systemImage: "globe.americas") }
                .tag(Tab.blog)
            SettingsView()
                .tabItem { Label("Settings", systemImage: "gearshape") }
                .tag(Tab.settings)
        }
        // Leaving the Inbox tab stamps what was visible as read, so it tucks
        // into "Earlier" on the next visit (PRD §4.5). Tab selection — not
        // onDisappear — so drilling into a reply doesn't count as leaving.
        .onChange(of: selection) { previous, _ in
            if previous == .inbox { inbox.markVisibleRead() }
        }
        .onChange(of: scenePhase) { _, phase in
            // Foreground poll (PRD §4.5).
            if phase == .active, inbox.hasEndpoint {
                Task { await inbox.poll() }
            }
            // Backgrounding while the Inbox is front-most also counts as leaving it.
            if phase != .active, selection == .inbox {
                inbox.markVisibleRead()
            }
        }
        // Overnight-camp auto-prompt on next foreground (PRD §4.6).
        .alert("Create a privacy zone?",
               isPresented: overnightPromptBinding,
               presenting: zoneStore.pendingPrompt) { _ in
            Button("Create zone") { zoneStore.acceptPrompt() }
            Button("Not now", role: .cancel) { zoneStore.clearPrompt() }
        } message: { prompt in
            Text("Looks like you stayed near \(prompt.locality ?? "this spot") overnight — create a lodging privacy zone there? Fixes inside it will never leave the phone.")
        }
    }

    private var overnightPromptBinding: Binding<Bool> {
        Binding(get: { zoneStore.pendingPrompt != nil },
                set: { if !$0 { zoneStore.clearPrompt() } })
    }
}
