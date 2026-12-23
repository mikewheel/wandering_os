import Foundation

/// The choices and wording of the delete confirmation (PRD §4.1 item 6).
///
/// An event can be removed from this phone, or deleted everywhere: from the
/// phone, the published page and the AI tools. An event that was never sent
/// exists only here, so it has one choice. A stream session can mix sent and
/// unsent fixes, so the wording names the split. An event deleted on the website
/// can only be removed from this phone, and so can the events of a deleted trip.
/// While the trip's deletion waits they keep both choices, because the trip can
/// come back. The deletion of a trip can be discarded until the server may have
/// it, and after that the dialog only says why not.
struct OutboxDeleteConfirmation: Equatable {
    enum Subject: Equatable {
        case capture
        /// A trip's start or end, which the server does not delete.
        case tripMarker
        /// A queued edit of an event on this phone.
        case edit
        /// A queued edit of an event on this phone that was deleted on the website.
        case editOfDeletedEvent
        /// A queued deletion, or an edit of an event that has left this phone.
        case deletion
        /// Any event of a trip the server has deleted.
        case deletedTrip
        /// Events that were deleted on the website.
        case deletedOnWebsite
        /// The deletion of a trip, which the server does not have.
        case tripDeletion
        /// The deletion of a trip, which the server may have.
        case unansweredTripDeletion
    }

    let subject: Subject
    /// No upload was tried: this phone holds the only copy.
    let neverSentCount: Int
    /// An upload was tried and not confirmed, so the server may have the event.
    let unconfirmedCount: Int
    let sentCount: Int
    /// The events' trip is being deleted, and can still come back.
    let tripDeletionWaits: Bool

    init(subject: Subject = .capture, neverSentCount: Int, unconfirmedCount: Int, sentCount: Int,
         tripDeletionWaits: Bool = false) {
        self.subject = subject
        self.neverSentCount = neverSentCount
        self.unconfirmedCount = unconfirmedCount
        self.sentCount = sentCount
        self.tripDeletionWaits = tripDeletionWaits
    }

    init(events: [Event], tripMark: TripDeletedMark? = nil) {
        let sent = events.filter { $0.status == .sent }.count
        let neverSent = events.filter { !$0.mayHaveReachedServer }.count
        let edited = events.compactMap(\.editedEvent)
        let subject: Subject = if tripMark == .confirmed {
            .deletedTrip
        } else if events.contains(where: { $0.type == .tripDelete }) {
            events.allSatisfy(\.canBeRemoved) ? .tripDeletion : .unansweredTripDeletion
        } else if !events.isEmpty, events.allSatisfy(\.deletedOnWebsite) {
            .deletedOnWebsite
        } else if !events.isEmpty, events.allSatisfy(\.type.isRevision) {
            edited.isEmpty ? .deletion : edited.allSatisfy(\.deletedOnWebsite) ? .editOfDeletedEvent : .edit
        } else if events.allSatisfy(\.type.canDelete) {
            .capture
        } else {
            .tripMarker
        }
        self.init(subject: subject, neverSentCount: neverSent,
                  unconfirmedCount: events.count - sent - neverSent, sentCount: sent,
                  tripDeletionWaits: tripMark == .waiting)
    }

    var totalCount: Int { neverSentCount + unconfirmedCount + sentCount }
    private var isChange: Bool { [.edit, .editOfDeletedEvent, .deletion].contains(subject) }
    private var atRiskCount: Int { neverSentCount + unconfirmedCount }

    /// Whether to offer deleting everywhere beside removing from this phone.
    var offersDeleteEverywhere: Bool { subject == .capture && unconfirmedCount + sentCount > 0 }

    /// False when the events have to stay on this phone.
    var offersRemoval: Bool { subject != .unansweredTripDeletion }

    static let deleteEverywhereLabel = "Delete everywhere"

    var title: String {
        if subject == .tripDeletion { return "Discard this deletion?" }
        if subject == .unansweredTripDeletion { return "This deletion can't be discarded" }
        if isChange { return totalCount == 1 ? "Discard this change?" : "Discard \(totalCount) changes?" }
        if neverSentCount == totalCount {
            return totalCount == 1 ? "Delete unsent event?" : "Delete unsent events?"
        }
        return totalCount == 1 ? "Delete this event?" : "Delete \(totalCount) events?"
    }

    /// The button that only affects this phone.
    var removeLabel: String {
        if subject == .tripDeletion { return "Discard deletion" }
        if isChange { return totalCount == 1 ? "Discard change" : "Discard \(totalCount) changes" }
        if neverSentCount == totalCount {
            return totalCount == 1 ? "Delete permanently" : "Delete \(totalCount) events permanently"
        }
        return "Remove from this phone"
    }

    var message: String {
        if subject == .tripDeletion {
            return "The server does not have it. The trip stays as it was, and its unsent events go out as before."
        }
        if subject == .unansweredTripDeletion {
            return "The server may have it already, and a deleted trip cannot come back. It stays in the Outbox until the server answers."
        }
        if subject == .edit {
            return "If the server does not have this change yet, this phone and the published page will show the event without it."
        }
        if subject == .editOfDeletedEvent {
            return "The event was deleted on the website. The copy on this phone stays as it is."
        }
        if subject == .deletion {
            return "If the server does not have it yet, the event stays as it was on the published page."
        }
        if subject == .deletedOnWebsite {
            return totalCount == 1
                ? "This event was deleted on the website, so only the copy on this phone is left to remove."
                : "These events were deleted on the website, so only the copies on this phone are left to remove."
        }
        if neverSentCount == totalCount {
            return totalCount == 1
                ? "This event hasn't been sent — deleting it destroys it permanently."
                : "These events haven't been sent — deleting them destroys them permanently."
        }

        let them = totalCount == 1 ? "it" : "them"
        var lines: [String] = []
        if offersDeleteEverywhere {
            lines.append("“\(Self.deleteEverywhereLabel)” takes \(them) off this phone, the published page and the AI tools. The private archive keeps a copy.")
        }
        if subject == .deletedTrip {
            lines.append(totalCount == 1
                ? "This trip was deleted, so only the copy on this phone is left to remove."
                : "This trip was deleted, so only the copies on this phone are left to remove.")
        } else {
            let received = sentCount == 0 ? " if the server received \(them)" : ""
            lines.append(tripDeletionWaits
                ? "This trip is being deleted. If it comes back, “\(removeLabel)” leaves the \(totalCount == 1 ? "event" : "events") on the published page\(received)."
                : "“\(removeLabel)” leaves \(them) on the published page\(received).")
        }
        if subject == .tripMarker { lines.append("A trip's start and end can't be deleted from the page.") }
        if atRiskCount > 0 {
            lines.append(totalCount == 1
                ? "The server has not confirmed this event, so this may be the only copy."
                : "The server has not confirmed \(atRiskCount) of them, so this phone may hold the only copy.")
        }
        return lines.joined(separator: "\n\n")
    }
}
