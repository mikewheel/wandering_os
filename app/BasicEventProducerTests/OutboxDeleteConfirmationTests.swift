import XCTest
@testable import BasicEventProducer

/// The delete confirmation: which choices it offers, and whether its wording
/// matches what each choice does.
final class OutboxDeleteConfirmationTests: XCTestCase {

    private func event(_ status: EventStatus, type: EventType = .locationStream,
                       attempted: Bool = true) -> Event {
        let event = Event(type: type)
        event.status = status
        if attempted { event.lastAttemptAt = Date() }
        return event
    }

    // MARK: Counting

    func testSplitsEventsByWhatTheServerMayHave() {
        let confirm = OutboxDeleteConfirmation(events: [
            event(.pending, attempted: false), event(.pending), event(.sending), event(.failed), event(.sent),
        ])
        XCTAssertEqual(confirm.neverSentCount, 1)
        XCTAssertEqual(confirm.unconfirmedCount, 3)
        XCTAssertEqual(confirm.sentCount, 1)
        XCTAssertEqual(confirm.totalCount, 5)
        XCTAssertEqual(confirm.subject, .capture)
    }

    // MARK: Never sent: the only copy is here, so there is one choice

    func testNeverSentEventHasOneChoice() {
        let confirm = OutboxDeleteConfirmation(events: [event(.pending, type: .note, attempted: false)])
        XCTAssertFalse(confirm.offersDeleteEverywhere)
        XCTAssertEqual(confirm.title, "Delete unsent event?")
        XCTAssertEqual(confirm.removeLabel, "Delete permanently")
        XCTAssertEqual(confirm.message,
                       "This event hasn't been sent — deleting it destroys it permanently.")
    }

    func testNeverSentSessionUsesThePlural() {
        let confirm = OutboxDeleteConfirmation(neverSentCount: 12, unconfirmedCount: 0, sentCount: 0)
        XCTAssertEqual(confirm.title, "Delete unsent events?")
        XCTAssertEqual(confirm.removeLabel, "Delete 12 events permanently")
        XCTAssertEqual(confirm.message,
                       "These events haven't been sent — deleting them destroys them permanently.")
    }

    // MARK: Sent: everywhere, or only here

    func testSentEventOffersBothChoices() {
        let confirm = OutboxDeleteConfirmation(events: [event(.sent, type: .photo)])
        XCTAssertTrue(confirm.offersDeleteEverywhere)
        XCTAssertEqual(confirm.title, "Delete this event?")
        XCTAssertEqual(confirm.removeLabel, "Remove from this phone")
        XCTAssertEqual(confirm.message, """
        “Delete everywhere” takes it off this phone, the published page and the AI tools. The private archive keeps a copy.

        “Remove from this phone” leaves it on the published page.
        """)
    }

    func testFailedEventOffersBothAndWarnsAboutTheOnlyCopy() {
        let confirm = OutboxDeleteConfirmation(events: [event(.failed, type: .note)])
        XCTAssertTrue(confirm.offersDeleteEverywhere)
        XCTAssertTrue(confirm.message.contains("leaves it on the published page if the server received it."))
        XCTAssertTrue(confirm.message.hasSuffix(
            "The server has not confirmed this event, so this may be the only copy."))
    }

    func testMixedSessionNamesTheUnconfirmedCount() {
        let confirm = OutboxDeleteConfirmation(neverSentCount: 2, unconfirmedCount: 10, sentCount: 35)
        XCTAssertEqual(confirm.title, "Delete 47 events?")
        XCTAssertTrue(confirm.message.contains("leaves them on the published page."))
        XCTAssertTrue(confirm.message.hasSuffix(
            "The server has not confirmed 12 of them, so this phone may hold the only copy."))
    }

    // MARK: Trip markers and queued changes

    func testTripMarkersCanOnlyBeRemovedFromThePhone() {
        for type in [EventType.tripStart, .tripEnd] {
            let confirm = OutboxDeleteConfirmation(events: [event(.sent, type: type)])
            XCTAssertFalse(confirm.offersDeleteEverywhere)
            XCTAssertEqual(confirm.removeLabel, "Remove from this phone")
            XCTAssertTrue(confirm.message.contains("can't be deleted from the page"))
        }
    }

    func testAQueuedChangeIsDiscarded() {
        let confirm = OutboxDeleteConfirmation(events: [event(.failed, type: .eventDelete)])
        XCTAssertEqual(confirm.subject, .change)
        XCTAssertFalse(confirm.offersDeleteEverywhere)
        XCTAssertEqual(confirm.title, "Discard this change?")
        XCTAssertEqual(confirm.removeLabel, "Discard change")
    }

    // MARK: A trip deleted on another device

    func testADeletedTripsEventsCanOnlyBeRemovedFromThePhone() {
        let confirm = OutboxDeleteConfirmation(events: [event(.sent, type: .photo), event(.failed, type: .note)],
                                               tripDeleted: true)
        XCTAssertEqual(confirm.subject, .deletedTrip)
        XCTAssertFalse(confirm.offersDeleteEverywhere)
        XCTAssertEqual(confirm.title, "Delete 2 events?")
        XCTAssertEqual(confirm.removeLabel, "Remove from this phone")
        XCTAssertEqual(confirm.message, """
        This trip was deleted on another device, and its page is gone.

        The server has not confirmed 1 of them, so this phone may hold the only copy.
        """)
    }

    func testADeletedTripsMarkersAndChangesAreRemovedLikeItsOtherEvents() {
        let marker = OutboxDeleteConfirmation(events: [event(.sent, type: .tripStart)], tripDeleted: true)
        XCTAssertEqual(marker.subject, .deletedTrip)
        XCTAssertEqual(marker.message, "This trip was deleted on another device, and its page is gone.")

        let change = OutboxDeleteConfirmation(events: [event(.pending, type: .eventEdit, attempted: false)],
                                              tripDeleted: true)
        XCTAssertEqual(change.subject, .deletedTrip)
        XCTAssertEqual(change.title, "Delete unsent event?")
        XCTAssertEqual(change.removeLabel, "Delete permanently")
    }
}
