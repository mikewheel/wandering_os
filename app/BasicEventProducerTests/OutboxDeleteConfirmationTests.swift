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

    @MainActor
    func testAQueuedChangeIsDiscarded() throws {
        let fixture = try StoreFixture()
        let note = fixture.attempted(.note, text: "Lunch"), gone = fixture.attempted(.note, text: "Dinner")
        let edit = try XCTUnwrap(fixture.store.edit(note, text: "Noodles"))
        let editOfGone = try XCTUnwrap(fixture.store.edit(gone, text: "Late dinner"))
        let deletion = try XCTUnwrap(fixture.store.deleteEverywhere([gone]).first)
        let onPageOnly = "If the server does not have it yet, the event stays as it was on the published page."
        for (change, message) in [
            (edit, "If the server does not have this change yet, this phone and the published page will show the event without it."),
            (deletion, onPageOnly),
            (editOfGone, onPageOnly),
        ] {
            let confirm = OutboxDeleteConfirmation(events: [change])
            XCTAssertFalse(confirm.offersDeleteEverywhere)
            XCTAssertEqual(confirm.title, "Discard this change?")
            XCTAssertEqual(confirm.removeLabel, "Discard change")
            XCTAssertEqual(confirm.message, message)
        }
    }

    /// The server cannot say what the event was before an edit, so the phone
    /// has nothing to go back to. A refused edit is off the event already.
    @MainActor
    func testADiscardedEditOfAnEventDeletedOnTheWebsiteLeavesTheCopyAsItIs() throws {
        for isRefused in [false, true] {
            let fixture = try StoreFixture()
            let note = fixture.attempted(.note, text: "Lunch")
            let edit = try XCTUnwrap(fixture.store.edit(note, text: "Noodles"))
            if isRefused {
                edit.isRejected = true
                fixture.store.showServerValues(of: [note.id])
            }
            note.deletedOnWebsite = true
            let shown = note.text

            let confirm = OutboxDeleteConfirmation(events: [edit])
            XCTAssertEqual(confirm.title, "Discard this change?")
            XCTAssertEqual(confirm.removeLabel, "Discard change")
            XCTAssertEqual(confirm.message,
                           "The event was deleted on the website. The copy on this phone stays as it is.")

            fixture.store.delete(edit)
            XCTAssertEqual(note.text, shown)
            XCTAssertEqual(shown, isRefused ? "Lunch" : "Noodles")
        }
    }

    /// Nothing is left of it anywhere but here, so the question offers the one
    /// choice and says why.
    func testAnEventDeletedOnTheWebsiteLeavesOneChoice() {
        let gone = [event(.sent), event(.sent)]
        gone.forEach { $0.deletedOnWebsite = true }
        let one = OutboxDeleteConfirmation(events: [gone[0]]), both = OutboxDeleteConfirmation(events: gone)
        XCTAssertEqual(one.message,
                       "This event was deleted on the website, so only the copy on this phone is left to remove.")
        XCTAssertEqual(both.message,
                       "These events were deleted on the website, so only the copies on this phone are left to remove.")
        for confirm in [one, both] {
            XCTAssertFalse(confirm.offersDeleteEverywhere)
            XCTAssertTrue(confirm.offersRemoval)
            XCTAssertEqual(confirm.removeLabel, "Remove from this phone")
        }
        XCTAssertTrue(OutboxDeleteConfirmation(events: gone + [event(.sent)]).offersDeleteEverywhere,
                      "the server still has one of them")
        XCTAssertEqual(OutboxDeleteConfirmation(events: gone, tripMark: .confirmed).subject, .deletedTrip)
    }

    // MARK: The deletion of a trip

    private func tripDeletion(_ status: EventStatus, attempted: Bool = true, refused: Bool = false) -> OutboxDeleteConfirmation {
        let deletion = event(status, type: .tripDelete, attempted: attempted)
        deletion.isRejected = refused
        return OutboxDeleteConfirmation(events: [deletion])
    }

    func testATripsDeletionTheServerCannotHaveIsDiscarded() {
        for confirm in [tripDeletion(.pending, attempted: false), tripDeletion(.failed, refused: true)] {
            XCTAssertEqual(confirm.subject, .tripDeletion)
            XCTAssertTrue(confirm.offersRemoval)
            XCTAssertFalse(confirm.offersDeleteEverywhere)
            XCTAssertEqual(confirm.title, "Discard this deletion?")
            XCTAssertEqual(confirm.removeLabel, "Discard deletion")
            XCTAssertEqual(confirm.message,
                           "The server does not have it. The trip stays as it was, and its unsent events go out as before.")
        }
    }

    func testATripsDeletionTheServerMayHaveStays() {
        for confirm in [tripDeletion(.pending), tripDeletion(.sending), tripDeletion(.failed)] {
            XCTAssertEqual(confirm.subject, .unansweredTripDeletion)
            XCTAssertFalse(confirm.offersRemoval)
            XCTAssertFalse(confirm.offersDeleteEverywhere)
            XCTAssertEqual(confirm.title, "This deletion can't be discarded")
            XCTAssertEqual(confirm.message,
                           "The server may have it already, and a deleted trip cannot come back. It stays in the Outbox until the server answers.")
        }
    }

    // MARK: A trip whose deletion waits

    /// The trip's page is still up. If the trip comes back, a copy removed
    /// from this phone only would leave the event public with nothing here to
    /// delete it with.
    func testASentEventOfATripBeingDeletedOffersBothChoices() {
        let confirm = OutboxDeleteConfirmation(events: [event(.sent, type: .photo)], tripMark: .waiting)
        XCTAssertTrue(confirm.offersDeleteEverywhere)
        XCTAssertEqual(confirm.title, "Delete this event?")
        XCTAssertEqual(confirm.removeLabel, "Remove from this phone")
        XCTAssertEqual(confirm.message, """
        “Delete everywhere” takes it off this phone, the published page and the AI tools. The private archive keeps a copy.

        This trip is being deleted. If it comes back, “Remove from this phone” leaves the event on the published page.
        """)
    }

    func testAnUnconfirmedSessionOfATripBeingDeletedOffersBothChoices() {
        let confirm = OutboxDeleteConfirmation(events: [event(.failed), event(.failed)], tripMark: .waiting)
        XCTAssertTrue(confirm.offersDeleteEverywhere)
        XCTAssertEqual(confirm.message, """
        “Delete everywhere” takes them off this phone, the published page and the AI tools. The private archive keeps a copy.

        This trip is being deleted. If it comes back, “Remove from this phone” leaves the events on the published page if the server received them.

        The server has not confirmed 2 of them, so this phone may hold the only copy.
        """)
    }

    func testWhatTheServerCannotHaveIsRemovedAsBefore() {
        let unsent = OutboxDeleteConfirmation(events: [event(.pending, type: .note, attempted: false)], tripMark: .waiting)
        XCTAssertFalse(unsent.offersDeleteEverywhere)
        XCTAssertEqual(unsent.message, "This event hasn't been sent — deleting it destroys it permanently.")

        let change = OutboxDeleteConfirmation(events: [event(.pending, type: .eventEdit, attempted: false)], tripMark: .waiting)
        XCTAssertEqual(change.title, "Discard this change?")
        XCTAssertEqual(change.removeLabel, "Discard change")

        let marker = OutboxDeleteConfirmation(events: [event(.sent, type: .tripStart)], tripMark: .waiting)
        XCTAssertFalse(marker.offersDeleteEverywhere)
        XCTAssertEqual(marker.message, """
        This trip is being deleted. If it comes back, “Remove from this phone” leaves the event on the published page.

        A trip's start and end can't be deleted from the page.
        """)
    }

    // MARK: A deleted trip

    func testADeletedTripsEventsCanOnlyBeRemovedFromThePhone() {
        let confirm = OutboxDeleteConfirmation(events: [event(.sent, type: .photo), event(.failed, type: .note)],
                                               tripMark: .confirmed)
        XCTAssertEqual(confirm.subject, .deletedTrip)
        XCTAssertFalse(confirm.offersDeleteEverywhere)
        XCTAssertTrue(confirm.offersRemoval)
        XCTAssertEqual(confirm.title, "Delete 2 events?")
        XCTAssertEqual(confirm.removeLabel, "Remove from this phone")
        XCTAssertEqual(confirm.message, """
        This trip was deleted, so only the copies on this phone are left to remove.

        The server has not confirmed 1 of them, so this phone may hold the only copy.
        """)
    }

    func testADeletedTripsMarkersAndChangesAreRemovedLikeItsOtherEvents() {
        let marker = OutboxDeleteConfirmation(events: [event(.sent, type: .tripStart)], tripMark: .confirmed)
        XCTAssertEqual(marker.subject, .deletedTrip)
        XCTAssertEqual(marker.message, "This trip was deleted, so only the copy on this phone is left to remove.")

        let change = OutboxDeleteConfirmation(events: [event(.pending, type: .eventEdit, attempted: false)],
                                              tripMark: .confirmed)
        XCTAssertEqual(change.subject, .deletedTrip)
        XCTAssertEqual(change.title, "Delete unsent event?")
        XCTAssertEqual(change.removeLabel, "Delete permanently")
    }
}
