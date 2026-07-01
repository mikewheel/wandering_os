import SwiftUI

struct RootView: View {
    var body: some View {
        TabView {
            CaptureHomeView()
                .tabItem { Label("Capture", systemImage: "plus.circle") }
            OutboxView()
                .tabItem { Label("Outbox", systemImage: "tray.full") }
            SettingsView()
                .tabItem { Label("Settings", systemImage: "gearshape") }
        }
    }
}
