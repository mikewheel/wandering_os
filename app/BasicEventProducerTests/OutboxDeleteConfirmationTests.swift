import XCTest
@testable import BasicEventProducer

/// PRD §4.1 item 6: delete semantics are honest about what's at stake. A
/// swiped Outbox row can be a partially-sent stream session (worst-of status
/// keeps it in the active section), so the destructive-delete confirmation
/// must scope its warning to the events that are actually unsent — the
/// already-sent ones are archived server-side and only leave this phone.
final class OutboxDeleteConfirmationTests: XCTestCase {

    private func event(_ status: EventStatus) -> Event {
        let event = Event(type: .locationStream)
        event.status = status
        return event
    }

    // MARK: Counting (anything not `.sent` still has its only copy here)

    func testCountsPendingSendingAndFailedAsUnsent() {
        let confirm = OutboxDeleteConfirmation(events: [
            event(.pending), event(.sending), event(.failed), event(.sent), event(.sent),
        ])
        XCTAssertEqual(confirm.unsentCount, 3)
        XCTAssertEqual(confirm.sentCount, 2)
        XCTAssertEqual(confirm.totalCount, 5)
    }

    func testCountsOfNoEventsAreZero() {
        let confirm = OutboxDeleteConfirmation(events: [])
        XCTAssertEqual(confirm.unsentCount, 0)
        XCTAssertEqual(confirm.sentCount, 0)
        XCTAssertEqual(confirm.totalCount, 0)
    }

    // MARK: All unsent — the original destructive copy, unchanged

    func testAllUnsentSingularKeepsOriginalCopy() {
        let confirm = OutboxDeleteConfirmation(unsentCount: 1, sentCount: 0)
        XCTAssertEqual(confirm.title, "Delete unsent event?")
        XCTAssertEqual(confirm.destructiveButtonLabel, "Delete permanently")
        XCTAssertEqual(confirm.message,
                       "This event hasn't been sent — deleting it destroys it permanently.")
    }

    func testAllUnsentPluralKeepsOriginalCopy() {
        let confirm = OutboxDeleteConfirmation(unsentCount: 12, sentCount: 0)
        XCTAssertEqual(confirm.title, "Delete unsent events?")
        XCTAssertEqual(confirm.destructiveButtonLabel, "Delete 12 events permanently")
        XCTAssertEqual(confirm.message,
                       "These events haven't been sent — deleting them destroys them permanently.")
    }

    // MARK: Mixed — the warning names the actual split, not "all unsent"

    func testMixedSessionScopesDestructionToTheUnsentCount() {
        let confirm = OutboxDeleteConfirmation(unsentCount: 12, sentCount: 35)
        XCTAssertEqual(confirm.title, "Delete 47 events?")
        XCTAssertEqual(confirm.destructiveButtonLabel, "Delete 47 events")
        XCTAssertEqual(confirm.message,
                       "12 of 47 events haven't been sent — deleting destroys those 12 permanently; the other 35 were already delivered and are only removed from this phone.")
    }

    func testMixedWithOneUnsentUsesSingularDestructionClause() {
        // The 49-sent/1-failed session: worst-of keeps it active, but only
        // one fix is actually at stake.
        let confirm = OutboxDeleteConfirmation(unsentCount: 1, sentCount: 49)
        XCTAssertEqual(confirm.message,
                       "1 of 50 events hasn't been sent — deleting destroys it permanently; the other 49 were already delivered and are only removed from this phone.")
    }

    func testMixedWithOneSentUsesSingularDeliveredClause() {
        let confirm = OutboxDeleteConfirmation(unsentCount: 2, sentCount: 1)
        XCTAssertEqual(confirm.message,
                       "2 of 3 events haven't been sent — deleting destroys those 2 permanently; the other was already delivered and is only removed from this phone.")
    }

    func testMixedFromEventsMatchesManualCounts() {
        let events = [event(.failed), event(.sent), event(.sent)]
        XCTAssertEqual(OutboxDeleteConfirmation(events: events),
                       OutboxDeleteConfirmation(unsentCount: 1, sentCount: 2))
    }

    // MARK: All sent — defensive; nothing is destroyed, removal is local-only

    func testAllSentPluralIsLocalOnlyRemovalCopy() {
        let confirm = OutboxDeleteConfirmation(unsentCount: 0, sentCount: 3)
        XCTAssertEqual(confirm.title, "Remove sent events?")
        XCTAssertEqual(confirm.destructiveButtonLabel, "Remove 3 from phone")
        XCTAssertEqual(confirm.message,
                       "These events were already sent — removing them only clears them from this phone; they stay archived server-side.")
    }

    func testAllSentSingularIsLocalOnlyRemovalCopy() {
        let confirm = OutboxDeleteConfirmation(unsentCount: 0, sentCount: 1)
        XCTAssertEqual(confirm.title, "Remove sent event?")
        XCTAssertEqual(confirm.destructiveButtonLabel, "Remove from phone")
        XCTAssertEqual(confirm.message,
                       "This event was already sent — removing it only clears it from this phone; it stays archived server-side.")
    }
}
