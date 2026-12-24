import SwiftData
import SwiftUI

/// A screen about events on this phone. It shows those that are still here,
/// because the properties of a removed event cannot be read. Once all of them
/// have been removed, as a trip's events are when the server accepts the
/// trip's deletion, it closes.
struct WhileStored<Content: View>: View {
    @Environment(\.dismiss) private var dismiss
    /// How many events had been removed at the last save.
    @State private var removals = 0
    private let events: [Event]
    private let content: ([Event]) -> Content

    init(_ events: [Event], @ViewBuilder content: @escaping ([Event]) -> Content) {
        self.events = events
        self.content = content
    }

    init(_ event: Event, @ViewBuilder content: @escaping () -> Content) {
        self.init([event]) { _ in content() }
    }

    var body: some View {
        let stored = self.stored
        Group {
            if stored.isEmpty {
                // A covered screen closes after the one on top of it.
                DidAppear { dismiss() }
            } else {
                content(stored)
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: ModelContext.didSave)) { _ in
            removals = events.count { !$0.isStored }
        }
    }

    private var stored: [Event] {
        _ = removals   // SwiftUI draws the screen again once this changes.
        return events.filter(\.isStored)
    }
}

/// An empty view that acts once its screen has finished appearing. `onAppear`
/// comes earlier, as soon as the screen on top starts to close, and SwiftUI can
/// lose a dismissal asked for during that transition.
private struct DidAppear: UIViewControllerRepresentable {
    let action: () -> Void

    func makeUIViewController(context: Context) -> Controller { Controller() }

    func updateUIViewController(_ controller: Controller, context: Context) { controller.action = action }

    final class Controller: UIViewController {
        var action: () -> Void = {}

        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            action()
        }
    }
}
