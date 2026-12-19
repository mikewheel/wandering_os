import SwiftUI

/// Events picked for deletion, with the wording fixed at that moment: once they
/// are deleted their properties can no longer be read.
struct PendingDeletion {
    let events: [Event]
    let confirmation: OutboxDeleteConfirmation

    init(_ events: [Event]) {
        self.events = events
        confirmation = OutboxDeleteConfirmation(events: events)
    }
}

extension View {
    /// Asks whether to delete the events everywhere or remove them from this phone.
    func deleteConfirmation(_ pending: Binding<PendingDeletion?>,
                            onDelete: @escaping () -> Void = {}) -> some View {
        modifier(DeleteConfirmationDialog(pending: pending, onDelete: onDelete))
    }
}

private struct DeleteConfirmationDialog: ViewModifier {
    @Environment(EventStore.self) private var store
    @Environment(EventProducer.self) private var producer
    @Binding var pending: PendingDeletion?
    let onDelete: () -> Void

    func body(content: Content) -> some View {
        content.confirmationDialog(
            pending?.confirmation.title ?? "",
            isPresented: Binding(get: { pending != nil }, set: { if !$0 { pending = nil } }),
            titleVisibility: .visible,
            presenting: pending
        ) { deletion in
            if deletion.confirmation.offersDeleteEverywhere {
                Button(OutboxDeleteConfirmation.deleteEverywhereLabel, role: .destructive) {
                    onDelete()
                    store.deleteEverywhere(deletion.events)
                    Task { await producer.resendDue() }
                }
                Button(deletion.confirmation.removeLabel) { remove(deletion.events) }
            } else {
                Button(deletion.confirmation.removeLabel, role: .destructive) { remove(deletion.events) }
            }
            Button("Cancel", role: .cancel) {}
        } message: { deletion in
            Text(deletion.confirmation.message)
        }
    }

    private func remove(_ events: [Event]) {
        onDelete()
        for event in events { store.delete(event) }
    }
}
