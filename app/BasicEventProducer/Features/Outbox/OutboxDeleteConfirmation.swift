import Foundation

/// The choices and wording of the delete confirmation (PRD §4.1 item 6).
///
/// An event can be removed from this phone, or deleted everywhere: from the
/// phone, the published page and the AI tools. An event that was never sent
/// exists only here, so it has one choice. A stream session can mix sent and
/// unsent fixes, so the wording names the split. The events of a trip deleted
/// on another device can only be removed from this phone.
struct OutboxDeleteConfirmation: Equatable {
    enum Subject: Equatable {
        case capture
        /// A trip's start or end, which the server does not delete.
        case tripMarker
        /// A queued edit or deletion.
        case change
        /// Any event of a trip deleted on another device.
        case deletedTrip
    }

    let subject: Subject
    /// No upload was tried: this phone holds the only copy.
    let neverSentCount: Int
    /// An upload was tried and not confirmed, so the server may have the event.
    let unconfirmedCount: Int
    let sentCount: Int

    init(subject: Subject = .capture, neverSentCount: Int, unconfirmedCount: Int, sentCount: Int) {
        self.subject = subject
        self.neverSentCount = neverSentCount
        self.unconfirmedCount = unconfirmedCount
        self.sentCount = sentCount
    }

    init(events: [Event], tripDeleted: Bool = false) {
        let sent = events.filter { $0.status == .sent }.count
        let neverSent = events.filter { !$0.mayHaveReachedServer }.count
        let subject: Subject = if tripDeleted {
            .deletedTrip
        } else if !events.isEmpty, events.allSatisfy(\.type.isRevision) {
            .change
        } else if events.allSatisfy(\.type.canDelete) {
            .capture
        } else {
            .tripMarker
        }
        self.init(subject: subject, neverSentCount: neverSent,
                  unconfirmedCount: events.count - sent - neverSent, sentCount: sent)
    }

    var totalCount: Int { neverSentCount + unconfirmedCount + sentCount }
    private var atRiskCount: Int { neverSentCount + unconfirmedCount }

    /// Whether to offer deleting everywhere beside removing from this phone.
    var offersDeleteEverywhere: Bool { subject == .capture && unconfirmedCount + sentCount > 0 }

    static let deleteEverywhereLabel = "Delete everywhere"

    var title: String {
        if subject == .change { return totalCount == 1 ? "Discard this change?" : "Discard \(totalCount) changes?" }
        if neverSentCount == totalCount {
            return totalCount == 1 ? "Delete unsent event?" : "Delete unsent events?"
        }
        return totalCount == 1 ? "Delete this event?" : "Delete \(totalCount) events?"
    }

    /// The button that only affects this phone.
    var removeLabel: String {
        if subject == .change { return totalCount == 1 ? "Discard change" : "Discard \(totalCount) changes" }
        if neverSentCount == totalCount {
            return totalCount == 1 ? "Delete permanently" : "Delete \(totalCount) events permanently"
        }
        return "Remove from this phone"
    }

    var message: String {
        if subject == .change {
            return "If the server does not have it yet, the event stays as it was on the published page."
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
            lines.append("This trip was deleted on another device, and its page is gone.")
        } else {
            lines.append("“\(removeLabel)” leaves \(them) on the published page"
                + (sentCount == 0 ? " if the server received \(them)." : "."))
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
