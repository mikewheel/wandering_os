import SwiftUI

struct RootView: View {
    @Environment(InboxService.self) private var inbox
    @Environment(PrivacyZoneStore.self) private var zoneStore
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        TabView {
            CaptureHomeView()
                .tabItem { Label("Capture", systemImage: "plus.circle") }
            OutboxView()
                .tabItem { Label("Outbox", systemImage: "tray.full") }
            InboxView()
                .tabItem { Label("Inbox", systemImage: "tray.and.arrow.down") }
                .badge(inbox.unreadCount)
            BlogView()
                .tabItem { Label("Blog", systemImage: "globe.americas") }
            SettingsView()
                .tabItem { Label("Settings", systemImage: "gearshape") }
        }
        .onChange(of: scenePhase) { _, phase in
            // Foreground poll (PRD §4.5).
            if phase == .active, inbox.hasEndpoint {
                Task { await inbox.poll() }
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
