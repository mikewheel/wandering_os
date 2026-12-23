import SwiftUI

/// Events picked for deletion, with the wording fixed at that moment: once they
/// are deleted their properties can no longer be read.
struct PendingDeletion {
    let events: [Event]
    let confirmation: OutboxDeleteConfirmation

    /// `tripMark`: the mark of the trip the events belong to.
    init(_ events: [Event], tripMark: TripDeletedMark? = nil) {
        self.events = events
        confirmation = OutboxDeleteConfirmation(events: events, tripMark: tripMark)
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
                Button(deletion.confirmation.removeLabel) { remove(deletion.events) }
            } else if deletion.confirmation.offersRemoval {
                Button(deletion.confirmation.removeLabel, role: .destructive) { remove(deletion.events) }
            }
            if deletion.confirmation.offersRemoval {
                Button("Cancel", role: .cancel) {}
            } else {
                Button("OK") {}
            }
        } message: { deletion in
            Text(deletion.confirmation.message)
        }
    }

    private func remove(_ events: [Event]) {
        let stored = events.filter(\.isStored)
        // A pass can send the deletion of a trip while the question is up.
        guard stored.allSatisfy(\.canBeRemoved) else {
            // Closing the question clears `pending`, so the new one comes after.
            Task { pending = PendingDeletion(stored) }
            return
        }
        store.delete(stored)
        // A trip whose deletion was discarded has events to send again.
        Task { await producer.resendDue() }
    }
}
