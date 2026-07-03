import SwiftUI

struct RootView: View {
    @Environment(InboxService.self) private var inbox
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
            SettingsView()
                .tabItem { Label("Settings", systemImage: "gearshape") }
        }
        .onChange(of: scenePhase) { _, phase in
            // Foreground poll (PRD §4.5).
            if phase == .active, inbox.hasEndpoint {
                Task { await inbox.poll() }
            }
        }
    }
}
