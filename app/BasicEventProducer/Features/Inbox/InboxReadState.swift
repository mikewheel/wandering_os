import Foundation

/// Pure read-state logic behind the Inbox's two-stage read UX (PRD §4.5):
/// items stay in "New" while the tab is open; leaving the tab stamps them
/// read (`readAt`), and on the next visit they render in a collapsed
/// "Earlier" section. The tab badge is the count of unstamped items.
enum InboxReadState {
    /// Tab-badge count — items not yet marked read.
    static func unreadCount(_ items: [InboxItem]) -> Int {
        items.count { $0.readAt == nil }
    }

    /// Unread items, newest arrival first (the "New" section).
    static func newItems(_ items: [InboxItem]) -> [InboxItem] {
        items.reversed().filter { $0.readAt == nil }
    }

    /// Already-read items, newest arrival first (the collapsed "Earlier" section).
    static func earlierItems(_ items: [InboxItem]) -> [InboxItem] {
        items.reversed().filter { $0.readAt != nil }
    }

    /// Stamp every unread item as read — called when the Inbox tab stops
    /// being visible. Existing stamps are preserved.
    static func markingAllRead(_ items: [InboxItem], at now: Date) -> [InboxItem] {
        items.map { item in
            guard item.readAt == nil else { return item }
            var stamped = item
            stamped.readAt = now
            return stamped
        }
    }

    /// Stamp one item as read — the swipe "Archive" action.
    static func markingRead(_ items: [InboxItem], id: String, at now: Date) -> [InboxItem] {
        items.map { item in
            guard item.id == id, item.readAt == nil else { return item }
            var stamped = item
            stamped.readAt = now
            return stamped
        }
    }

    /// Drop one item — the swipe "Delete" action (local-only; bot replies
    /// stay archived server-side).
    static func removing(_ items: [InboxItem], id: String) -> [InboxItem] {
        items.filter { $0.id != id }
    }

    /// One-time upgrade from the legacy single unread counter: the newest
    /// `legacyUnreadCount` items stay unread, everything older is stamped
    /// read — so the badge count survives the upgrade.
    static func migratingLegacyUnread(_ items: [InboxItem],
                                      legacyUnreadCount: Int,
                                      at now: Date) -> [InboxItem] {
        let keepUnread = max(0, legacyUnreadCount)
        let stampBefore = max(0, items.count - keepUnread)
        return items.enumerated().map { index, item in
            guard index < stampBefore, item.readAt == nil else { return item }
            var stamped = item
            stamped.readAt = now
            return stamped
        }
    }
}
