import SwiftUI
import XCTest
@testable import BasicEventProducer

/// PRD §4.5: per-item read state — New/Earlier partitioning, read stamping,
/// archive/delete transitions, the legacy-counter migration, (dossier
/// gotcha) decoding of pre-readAt inbox.json archives, and the scene-phase
/// leave policy (nothing vanishes mid-read).
final class InboxReadStateTests: XCTestCase {

    private let now = Date(timeIntervalSince1970: 1_000_000)

    /// Items arrive oldest-first; `index` spaces receivedAt so order is visible.
    private func item(_ id: String, index: Int = 0, readAt: Date? = nil) -> InboxItem {
        InboxItem(eventId: id, type: "bot_reply", createdAt: nil, text: nil,
                  meta: nil, receivedAt: now.addingTimeInterval(Double(index)), readAt: readAt)
    }

    // MARK: Unread count (tab badge = readAt == nil)

    func testUnreadCountCountsOnlyUnstampedItems() {
        let items = [item("a", readAt: now), item("b"), item("c")]
        XCTAssertEqual(InboxReadState.unreadCount(items), 2)
    }

    func testUnreadCountOfNoItemsIsZero() {
        XCTAssertEqual(InboxReadState.unreadCount([]), 0)
    }

    // MARK: New / Earlier partitioning (newest arrival first)

    func testNewItemsAreTheUnreadOnesNewestFirst() {
        let items = [item("old", index: 0), item("read", index: 1, readAt: now), item("new", index: 2)]
        XCTAssertEqual(InboxReadState.newItems(items).map(\.id), ["new", "old"])
    }

    func testEarlierItemsAreTheReadOnesNewestFirst() {
        let items = [item("a", index: 0, readAt: now), item("b", index: 1), item("c", index: 2, readAt: now)]
        XCTAssertEqual(InboxReadState.earlierItems(items).map(\.id), ["c", "a"])
    }

    // MARK: Read transitions

    func testMarkingAllReadStampsEveryUnreadItem() {
        let items = [item("a"), item("b")]
        let stamped = InboxReadState.markingAllRead(items, at: now)
        XCTAssertEqual(stamped.compactMap(\.readAt), [now, now])
    }

    func testMarkingAllReadKeepsExistingStamps() {
        let earlier = now.addingTimeInterval(-100)
        let items = [item("a", readAt: earlier), item("b")]
        let stamped = InboxReadState.markingAllRead(items, at: now)
        XCTAssertEqual(stamped[0].readAt, earlier)
        XCTAssertEqual(stamped[1].readAt, now)
    }

    func testMarkingReadStampsOnlyTheGivenId() {
        let items = [item("a"), item("b")]
        let stamped = InboxReadState.markingRead(items, id: "b", at: now)
        XCTAssertNil(stamped[0].readAt)
        XCTAssertEqual(stamped[1].readAt, now)
    }

    func testRemovingDropsOnlyTheGivenId() {
        let items = [item("a"), item("b"), item("c")]
        XCTAssertEqual(InboxReadState.removing(items, id: "b").map(\.id), ["a", "c"])
    }

    // MARK: Legacy single-counter migration (badge count survives the upgrade)

    func testMigrationKeepsTheNewestLegacyCountItemsUnread() {
        let items = (0..<5).map { item("i\($0)", index: $0) }
        let migrated = InboxReadState.migratingLegacyUnread(items, legacyUnreadCount: 2, at: now)
        XCTAssertEqual(migrated.map { $0.readAt == nil }, [false, false, false, true, true])
        XCTAssertEqual(InboxReadState.unreadCount(migrated), 2)
    }

    func testMigrationWithZeroLegacyCountStampsEverything() {
        let items = [item("a"), item("b")]
        let migrated = InboxReadState.migratingLegacyUnread(items, legacyUnreadCount: 0, at: now)
        XCTAssertEqual(InboxReadState.unreadCount(migrated), 0)
    }

    func testMigrationWithOversizedLegacyCountKeepsAllUnread() {
        let items = [item("a"), item("b")]
        let migrated = InboxReadState.migratingLegacyUnread(items, legacyUnreadCount: 10, at: now)
        XCTAssertEqual(InboxReadState.unreadCount(migrated), 2)
    }

    func testMigrationKeepsExistingReadStamps() {
        let earlier = now.addingTimeInterval(-100)
        let items = [item("a", index: 0, readAt: earlier), item("b", index: 1)]
        let migrated = InboxReadState.migratingLegacyUnread(items, legacyUnreadCount: 1, at: now)
        XCTAssertEqual(migrated[0].readAt, earlier)
        XCTAssertNil(migrated[1].readAt)
    }

    // MARK: Legacy inbox.json decoding (readAt must be optional/defaulted)

    func testLegacyInboxJSONWithoutReadAtStillDecodes() throws {
        // Byte-for-byte what the pre-readAt app persisted: no readAt key,
        // receivedAt as a bare Double (JSONEncoder's default date strategy).
        let legacy = """
        [{"eventId":"evt-1","type":"bot_reply","createdAt":"2025-10-07T12:00:00.000Z",\
        "text":"hi","meta":{"replyTo":"abc"},"receivedAt":760000000.0}]
        """
        let items = try JSONDecoder().decode([InboxItem].self, from: Data(legacy.utf8))
        XCTAssertEqual(items.count, 1)
        XCTAssertEqual(items[0].eventId, "evt-1")
        XCTAssertEqual(items[0].replyTo, "abc")
        XCTAssertNil(items[0].readAt)
    }

    func testReadAtRoundTripsThroughCodable() throws {
        let original = [item("a", readAt: now), item("b")]
        let data = try JSONEncoder().encode(original)
        let decoded = try JSONDecoder().decode([InboxItem].self, from: data)
        XCTAssertEqual(decoded, original)
        XCTAssertEqual(decoded[0].readAt, now)
        XCTAssertNil(decoded[1].readAt)
    }

    // MARK: Scene-phase leave policy (nothing vanishes mid-read)

    /// Control Center / Notification Center pull-downs, incoming-call
    /// banners, and app-switcher peeks all surface as `.inactive` — none of
    /// them mean the user left the Inbox, so none may stamp items read.
    func testTransientInactiveDoesNotCountAsLeavingInbox() {
        XCTAssertFalse(RootView.scenePhaseLeavesInbox(.inactive))
    }

    func testBecomingActiveDoesNotCountAsLeavingInbox() {
        XCTAssertFalse(RootView.scenePhaseLeavesInbox(.active))
    }

    func testFullBackgroundingCountsAsLeavingInbox() {
        XCTAssertTrue(RootView.scenePhaseLeavesInbox(.background))
    }
}
