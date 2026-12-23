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

    /// A change to an event of a trip deleted on another device stays on the
    /// phone, so the edit sheet promises neither the page nor a send.
    func testTheEditSheetSaysWhereAChangeGoes() {
        XCTAssertEqual(EditEventSheet.outcome(mayHaveReachedServer: true, tripDeleted: false),
                       "The published page and the AI tools will show the change. The private archive keeps the original.")
        XCTAssertEqual(EditEventSheet.outcome(mayHaveReachedServer: false, tripDeleted: false),
                       "This event has not been sent yet. It goes out with the change.")
        for sent in [true, false] {
            XCTAssertEqual(EditEventSheet.outcome(mayHaveReachedServer: sent, tripDeleted: true),
                           "This event's trip was deleted on another device, so the change stays on this phone.")
        }
    }

    /// A deleted trip has no page, so the place note keeps only the reasons a
    /// spot cannot be chosen.
    func testThePlaceNoteOfADeletedTripsEventPromisesNoPage() {
        let spot = EventChanges.Place.at(latitude: 35.0116, longitude: 135.7681)
        func note(_ place: EventChanges.Place?, _ effect: PlaceEdit.ZoneEffect?, deleted: Bool) -> String? {
            EditEventSheet.placeNote(for: place, effect: effect, inTrip: true, tripDeleted: deleted)
        }
        XCTAssertEqual(note(spot, .decoy, deleted: false), "The page will show this zone's decoy point.")
        XCTAssertEqual(note(.nowhere, nil, deleted: false), PlaceEdit.removalNote(inTrip: true))
        XCTAssertNil(note(nil, nil, deleted: false), "the place is unchanged")

        XCTAssertNil(note(spot, .decoy, deleted: true))
        XCTAssertNil(note(.nowhere, nil, deleted: true))
        XCTAssertNil(note(spot, .clear, deleted: true))
        for effect in [PlaceEdit.ZoneEffect.hidden, .decoyNotInUse] {
            XCTAssertEqual(note(spot, effect, deleted: true), effect.message, "why the spot cannot be chosen")
        }
    }
}
