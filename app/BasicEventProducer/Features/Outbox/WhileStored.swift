import SwiftData
import SwiftUI

/// A screen about events on this phone. It closes once all of them have been
/// removed, as a trip's events are when the server accepts the trip's
/// deletion, because the properties of a removed event cannot be read.
struct WhileStored<Content: View>: View {
    @Environment(\.dismiss) private var dismiss
    @State private var isGone = false
    private let events: [Event]
    private let content: () -> Content

    init(_ events: [Event], @ViewBuilder content: @escaping () -> Content) {
        self.events = events
        self.content = content
    }

    var body: some View {
        Group {
            if isGone || !hasStoredEvent {
                // A covered screen closes after the one on top of it.
                DidAppear { dismiss() }
            } else {
                content()
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: ModelContext.didSave)) { _ in
            if !isGone, !hasStoredEvent { isGone = true }
        }
    }

    private var hasStoredEvent: Bool { events.contains(where: \.isStored) }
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
