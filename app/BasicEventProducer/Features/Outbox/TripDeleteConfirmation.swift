import SwiftUI

/// The question "Delete trip…" asks. The trip, the counts and the wording are
/// fixed when it is asked, so "Delete trip" deletes the trip it names. The
/// first paragraph is the website's.
struct TripDeleteConfirmation: Equatable {
    let tripID: UUID
    let name: String
    /// The trip's events on this phone, without queued edits and deletions.
    let eventCount: Int
    /// No upload was tried: this phone holds the only copy.
    let neverSentCount: Int
    /// An upload was tried and not confirmed, so the server may have the event.
    let unconfirmedCount: Int

    static let menuLabel = "Delete trip…"
    static let deleteLabel = "Delete trip"
    /// In the menu of the trip under way, in place of "Delete trip…".
    static let endFirst = "To delete this trip, end it first."

    init(tripID: UUID = UUID(), name: String, eventCount: Int, neverSentCount: Int = 0, unconfirmedCount: Int = 0) {
        self.tripID = tripID
        self.name = name
        self.eventCount = eventCount
        self.neverSentCount = neverSentCount
        self.unconfirmedCount = unconfirmedCount
    }

    init(trip: TripRecord, events: [Event]) {
        let sent = events.filter { $0.status == .sent }.count
        let neverSent = events.filter { !$0.mayHaveReachedServer }.count
        self.init(tripID: trip.id, name: trip.name, eventCount: events.count, neverSentCount: neverSent,
                  unconfirmedCount: events.count - sent - neverSent)
    }

    var title: String { "Delete \(name)?" }

    var message: String {
        var paragraphs = ["Its page, its homepage entry and its answers in MCP go. The private archive keeps its events. This cannot be undone."]
        paragraphs.append(eventCount == 1
            ? "Its one event on this phone goes too, once the server has the deletion."
            : "Its \(eventCount.formatted()) events on this phone go too, once the server has the deletion.")
        if neverSentCount > 0 {
            let only = neverSentCount == 1
                ? "This phone holds the only copy, and the archive never gets it."
                : "This phone holds the only copies, and the archive never gets them."
            paragraphs.append("\(neverSent) \(only)")
        }
        if unconfirmedCount > 0 {
            let them = eventCount == 1 ? "it" : "\(unconfirmedCount.formatted()) of them"
            paragraphs.append("The server has not confirmed \(them), so this phone may hold the only copy.")
        }
        return paragraphs.joined(separator: "\n\n")
    }

    private var neverSent: String {
        if eventCount == 1 { return "It was never sent." }
        if neverSentCount == eventCount { return "None of them was sent." }
        return neverSentCount == 1 ? "1 of them was never sent." : "\(neverSentCount.formatted()) of them were never sent."
    }
}

extension TripDeletionState {
    /// The footer of the deletion's own screen.
    var explanation: String {
        switch self {
        case .unsent:
            return "The trip's events leave this phone once the server has this deletion. Until it is sent, “Discard deletion” brings the trip back."
        case .unanswered:
            return "The server may have this deletion already, so it can't be discarded. It stays in the Outbox until the server answers."
        case .refused:
            return "The server refused this deletion, so the trip is unchanged and this deletion is not sent again. To try again, use “\(TripDeleteConfirmation.menuLabel)” in the trip's section of the Outbox."
        case .accepted:
            return "The server has deleted the trip, and its events have left this phone."
        }
    }
}

extension TripDeletedMark {
    /// The footer on the screen of one of the trip's events.
    var eventNote: String {
        switch self {
        case .waiting:
            return "This event's trip is being deleted. The event and changes to it are not sent unless the trip comes back."
        case .confirmed:
            return "This event's trip was deleted, so the event is not sent and changes to it stay on this phone."
        }
    }
}

extension View {
    /// Asks whether to delete a trip, and deletes the one the question named.
    func tripDeleteConfirmation(_ question: Binding<TripDeleteConfirmation?>) -> some View {
        modifier(TripDeleteDialog(question: question))
    }
}

private struct TripDeleteDialog: ViewModifier {
    @Environment(EventProducer.self) private var producer
    @Binding var question: TripDeleteConfirmation?

    func body(content: Content) -> some View {
        content.confirmationDialog(
            question?.title ?? "",
            isPresented: Binding(get: { question != nil }, set: { if !$0 { question = nil } }),
            titleVisibility: .visible,
            presenting: question
        ) { question in
            Button(TripDeleteConfirmation.deleteLabel, role: .destructive) { producer.deleteTrip(question.tripID) }
            Button("Cancel", role: .cancel) {}
        } message: { question in
            Text(question.message)
        }
    }
}
