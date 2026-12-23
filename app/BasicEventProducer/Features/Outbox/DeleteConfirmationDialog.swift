import SwiftUI

/// Events picked for deletion, with the wording fixed at that moment: once they
/// are deleted their properties can no longer be read.
struct PendingDeletion {
    let events: [Event]
    let confirmation: OutboxDeleteConfirmation

    /// `tripDeleted`: the events belong to a trip deleted on another device.
    init(_ events: [Event], tripDeleted: Bool = false) {
        self.events = events
        confirmation = OutboxDeleteConfirmation(events: events, tripDeleted: tripDeleted)
    }
}

extension View {
    /// Asks whether to delete the events everywhere or remove them from this phone.
    func deleteConfirmation(_ pending: Binding<PendingDeletion?>) -> some View {
        modifier(DeleteConfirmationDialog(pending: pending))
    }
}

private struct DeleteConfirmationDialog: ViewModifier {
    @Environment(EventStore.self) private var store
    @Environment(EventProducer.self) private var producer
    @Binding var pending: PendingDeletion?

    func body(content: Content) -> some View {
        content.confirmationDialog(
            pending?.confirmation.title ?? "",
            isPresented: Binding(get: { pending != nil }, set: { if !$0 { pending = nil } }),
            titleVisibility: .visible,
            presenting: pending
        ) { deletion in
            if deletion.confirmation.offersDeleteEverywhere {
                Button(OutboxDeleteConfirmation.deleteEverywhereLabel, role: .destructive) {
                    store.deleteEverywhere(deletion.events)
                    Task { await producer.resendDue() }
                }
                Button(deletion.confirmation.removeLabel) { store.delete(deletion.events) }
            } else {
                Button(deletion.confirmation.removeLabel, role: .destructive) { store.delete(deletion.events) }
            }
            Button("Cancel", role: .cancel) {}
        } message: { deletion in
            Text(deletion.confirmation.message)
        }
    }
}
