import SwiftUI

/// Where an event stands, for its row: its delivery status, or that it or its
/// trip was deleted, after which nothing about it is sent.
struct EventStatusLabel: View {
    let event: Event
    /// The event's trip was deleted.
    let tripDeleted: Bool

    var body: some View {
        if tripDeleted {
            TripDeletedLabel()
        } else if event.deletedOnWebsite {
            Text("Deleted on the website")
                .font(.caption)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.trailing)
        } else {
            StatusBadge(status: event.status)
        }
    }
}
