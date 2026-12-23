import XCTest
@testable import BasicEventProducer

/// The event detail screen.
@MainActor
final class EventDetailTests: XCTestCase {
    /// The server's logs carry each event's id, so every event shows the id it
    /// was sent with, including a fix that went out in a batch and has no
    /// remote id.
    func testTheEventIDRowShowsTheEventsOwnID() throws {
        let fixture = try StoreFixture()
        let fix = fixture.attempted(.locationStream, status: .sent)
        XCTAssertNil(fix.remoteID)
        XCTAssertEqual(EventIDRow(event: fix).value, fix.id.uuidString.lowercased())
        XCTAssertEqual(EventIDRow(event: fix).value, EnvelopeBuilder.envelope(for: fix).eventId)
    }

    /// A change to an event of a deleted trip stays on the phone, so the edit
    /// sheet promises neither the page nor a send. While the trip's deletion
    /// waits, the change is queued with the trip and can still be published.
    func testTheEditSheetSaysWhereAChangeGoes() {
        XCTAssertEqual(EditEventSheet.outcome(mayHaveReachedServer: true, tripMark: nil),
                       "The published page and the AI tools will show the change. The private archive keeps the original.")
        XCTAssertEqual(EditEventSheet.outcome(mayHaveReachedServer: false, tripMark: nil),
                       "This event has not been sent yet. It goes out with the change.")
        XCTAssertEqual(EditEventSheet.outcome(mayHaveReachedServer: true, tripMark: .waiting),
                       "This event's trip is being deleted. If the trip comes back, the published page and the AI tools will show the change.")
        XCTAssertEqual(EditEventSheet.outcome(mayHaveReachedServer: false, tripMark: .waiting),
                       "This event's trip is being deleted. If the trip comes back, the event goes out with the change.")
        for sent in [true, false] {
            XCTAssertEqual(EditEventSheet.outcome(mayHaveReachedServer: sent, tripMark: .confirmed),
                           "This event's trip was deleted, so the change stays on this phone.")
        }
        for mark in [nil, TripDeletedMark.waiting, .confirmed] {
            XCTAssertEqual(EditEventSheet.outcome(mayHaveReachedServer: true, tripMark: mark, deletedOnWebsite: true),
                           "This event was deleted on the website, so it can't be edited.")
        }
    }

    func testTheEventScreenSaysWhetherAnythingIsStillSent() {
        XCTAssertEqual(TripDeletedMark.waiting.eventNote,
                       "This event's trip is being deleted. The event and changes to it are not sent unless the trip comes back.")
        XCTAssertEqual(TripDeletedMark.confirmed.eventNote,
                       "This event's trip was deleted, so the event is not sent and changes to it stay on this phone.")
    }

    /// The footer of a trip's deletion says what can still happen to the trip.
    func testATripsDeletionSaysWhereItStands() {
        XCTAssertEqual(TripDeletionState.unsent.explanation,
                       "The trip's events leave this phone once the server has this deletion. Until it is sent, “Discard deletion” brings the trip back.")
        XCTAssertEqual(TripDeletionState.unanswered.explanation,
                       "The server may have this deletion already, so it can't be discarded. It stays in the Outbox until the server answers.")
        XCTAssertEqual(TripDeletionState.refused.explanation,
                       "The server refused this deletion, so the trip is unchanged and this deletion is not sent again. To try again, use “Delete trip…” in the trip's section of the Outbox.")
        XCTAssertEqual(TripDeletionState.accepted.explanation,
                       "The server has deleted the trip, and its events have left this phone.")
    }

    /// A deleted trip has no page, so the place note keeps only the reasons a
    /// spot cannot be chosen. While the deletion waits, the change can still
    /// reach the page.
    func testThePlaceNoteOfADeletedTripsEventPromisesNoPage() {
        let spot = EventChanges.Place.at(latitude: 35.0116, longitude: 135.7681)
        func note(_ place: EventChanges.Place?, _ effect: PlaceEdit.ZoneEffect?, _ mark: TripDeletedMark?) -> String? {
            EditEventSheet.placeNote(for: place, effect: effect, inTrip: true, tripMark: mark)
        }
        for mark in [nil, TripDeletedMark.waiting] {
            XCTAssertEqual(note(spot, .decoy, mark), "The page will show this zone's decoy point.")
            XCTAssertEqual(note(.nowhere, nil, mark), PlaceEdit.removalNote(inTrip: true))
            XCTAssertNil(note(nil, nil, mark), "the place is unchanged")
        }

        XCTAssertNil(note(spot, .decoy, .confirmed))
        XCTAssertNil(note(.nowhere, nil, .confirmed))
        XCTAssertNil(note(spot, .clear, .confirmed))
        for effect in [PlaceEdit.ZoneEffect.hidden, .decoyNotInUse, .zonesUnknown] {
            XCTAssertEqual(note(spot, effect, .confirmed), effect.message, "why the spot cannot be chosen")
        }
    }
}
