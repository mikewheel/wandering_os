import SwiftUI

struct RootView: View {
    @Environment(AppSettings.self) private var settings
    @Environment(EventProducer.self) private var producer
    @Environment(InboxService.self) private var inbox
    @Environment(PrivacyZoneStore.self) private var zoneStore
    @Environment(TripStateService.self) private var tripState
    @Environment(WorkoutImporter.self) private var workouts
    @Environment(\.scenePhase) private var scenePhase

    private enum Tab: Hashable { case capture, outbox, inbox, blog, settings }
    @State private var selection: Tab = .capture

    var body: some View {
        TabView(selection: $selection) {
            CaptureHomeView()
                .tabItem { Label("Capture", systemImage: "plus.circle") }
                .tag(Tab.capture)
            OutboxView(isOnScreen: selection == .outbox && scenePhase != .background)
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
        // (Scene-phase leaves are handled below, gated on .background.)
        .onChange(of: selection) { previous, _ in
            if previous == .inbox { inbox.markVisibleRead() }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                // Foreground poll (PRD §4.5).
                if inbox.hasEndpoint { Task { await inbox.poll() } }
                // Catch up on whatever failed or waited while the app was away.
                Task { await producer.resendDue() }
                Task { await zoneStore.sync() }
                // Workouts the watch saved while the app was away (PRD §4.12).
                Task { await workouts.importNew() }
            }
            // Fully backgrounding while the Inbox is front-most also counts
            // as leaving it. Transient `.inactive` blips do NOT — see
            // `scenePhaseLeavesInbox`.
            if Self.scenePhaseLeavesInbox(phase), selection == .inbox {
                inbox.markVisibleRead()
            }
        }
        // At launch too: the active trip may have been released, renamed or
        // deleted on the website meanwhile.
        .onChange(of: scenePhase, initial: true) { _, phase in
            if phase == .active { Task { await tripState.checkActiveTrip() } }
        }
        .onChange(of: settings.autoSend) { Task { await producer.resendDue() } }
        .alert("Trip deleted", isPresented: deletionNoticeBinding,
               presenting: tripState.unannouncedDeletions.first) { _ in
            Button("OK", role: .cancel) {}
        } message: { name in
            Text("“\(name)” was deleted on another device, so this phone stopped recording it. Its events stay in the Outbox and are not sent.")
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

    private var deletionNoticeBinding: Binding<Bool> {
        Binding(get: { !tripState.unannouncedDeletions.isEmpty },
                set: { if !$0 { tripState.acknowledgeDeletion() } })
    }

    /// Whether a scene-phase change counts as leaving the Inbox tab
    /// (PRD §4.5). Only a full `.background` transition qualifies —
    /// transient `.inactive` blips (Control Center, Notification Center,
    /// an incoming-call banner, the app-switcher peek) keep the list on
    /// screen, and stamping then would tuck New items into the collapsed
    /// "Earlier" section mid-read.
    static func scenePhaseLeavesInbox(_ phase: ScenePhase) -> Bool {
        phase == .background
    }
}
