import Foundation

/// The copy behind the Outbox's destructive-delete confirmation (PRD §4.1
/// item 6: delete semantics are honest about what's at stake).
///
/// A swiped row can be a partially-sent stream session — worst-of status
/// keeps it in the active section even when most of its fixes were already
/// delivered — so a delete can mix unsent events (this phone holds the only
/// copy; deleting destroys them) with sent ones (archived server-side;
/// deleting only clears the local copy). The title, button, and message
/// scope the destructive warning to the actually-unsent count.
struct OutboxDeleteConfirmation: Equatable {
    let unsentCount: Int
    let sentCount: Int

    init(unsentCount: Int, sentCount: Int) {
        self.unsentCount = unsentCount
        self.sentCount = sentCount
    }

    /// Split `events` by delivery status — anything not `.sent`
    /// (pending/sending/failed) still has its only copy on this phone.
    init(events: [Event]) {
        let unsent = events.filter { $0.status != .sent }.count
        self.init(unsentCount: unsent, sentCount: events.count - unsent)
    }

    var totalCount: Int { unsentCount + sentCount }

    var title: String {
        if sentCount == 0 {
            return unsentCount == 1 ? "Delete unsent event?" : "Delete unsent events?"
        }
        if unsentCount == 0 {
            return sentCount == 1 ? "Remove sent event?" : "Remove sent events?"
        }
        return "Delete \(totalCount) events?"
    }

    var destructiveButtonLabel: String {
        if sentCount == 0 {
            return unsentCount == 1 ? "Delete permanently" : "Delete \(unsentCount) events permanently"
        }
        if unsentCount == 0 {
            return sentCount == 1 ? "Remove from phone" : "Remove \(sentCount) from phone"
        }
        return "Delete \(totalCount) events"
    }

    var message: String {
        if sentCount == 0 {
            return unsentCount == 1
                ? "This event hasn't been sent — deleting it destroys it permanently."
                : "These events haven't been sent — deleting them destroys them permanently."
        }
        if unsentCount == 0 {
            return sentCount == 1
                ? "This event was already sent — removing it only clears it from this phone; it stays archived server-side."
                : "These events were already sent — removing them only clears them from this phone; they stay archived server-side."
        }
        let destroyed = unsentCount == 1
            ? "1 of \(totalCount) events hasn't been sent — deleting destroys it permanently"
            : "\(unsentCount) of \(totalCount) events haven't been sent — deleting destroys those \(unsentCount) permanently"
        let kept = sentCount == 1
            ? "the other was already delivered and is only removed from this phone"
            : "the other \(sentCount) were already delivered and are only removed from this phone"
        return "\(destroyed); \(kept)."
    }
}
