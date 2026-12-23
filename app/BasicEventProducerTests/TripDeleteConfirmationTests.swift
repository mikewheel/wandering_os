import XCTest
@testable import BasicEventProducer

/// The question "Delete trip…" asks before it queues a `trip_delete`.
final class TripDeleteConfirmationTests: XCTestCase {
    /// What the website says in the same place.
    private let consequence = "Its page, its homepage entry and its answers in MCP go. "
        + "The private archive keeps its events. This cannot be undone."

    private func message(events: Int, neverSent: Int = 0, unconfirmed: Int = 0) -> [String] {
        TripDeleteConfirmation(name: "Kyoto", eventCount: events, neverSentCount: neverSent,
                               unconfirmedCount: unconfirmed)
            .message.components(separatedBy: "\n\n")
    }

    func testItNamesTheTripAndCountsItsEvents() {
        let trip = TripRecord(id: UUID(), name: "Kyoto · Jul 2026", startedAt: Date(), endedAt: Date(),
                              publishWhileLive: nil)
        let events = [EventStatus.sent, .sent, .failed, .pending, .pending].map { status in
            let event = Event(type: .note, tripId: trip.id)
            event.status = status
            if status != .pending { event.lastAttemptAt = Date() }
            return event
        }

        let question = TripDeleteConfirmation(trip: trip, events: events)

        XCTAssertEqual(question.tripID, trip.id)
        XCTAssertEqual(question.title, "Delete Kyoto · Jul 2026?")
        XCTAssertEqual(question, TripDeleteConfirmation(tripID: trip.id, name: "Kyoto · Jul 2026", eventCount: 5,
                                                        neverSentCount: 2, unconfirmedCount: 1))
    }

    func testEverythingSent() {
        XCTAssertEqual(message(events: 47), [
            consequence,
            "Its 47 events on this phone go too, once the server has the deletion.",
        ])
        XCTAssertEqual(message(events: 1), [
            consequence,
            "Its one event on this phone goes too, once the server has the deletion.",
        ])
    }

    func testNeverSentEventsExistOnlyHere() {
        XCTAssertEqual(message(events: 47, neverSent: 1).last,
                       "1 of them was never sent. This phone holds the only copy, and the archive never gets it.")
        XCTAssertEqual(message(events: 1_247, neverSent: 1_012).suffix(2), [
            "Its \(1_247.formatted()) events on this phone go too, once the server has the deletion.",
            "\(1_012.formatted()) of them were never sent. This phone holds the only copies, and the archive never gets them.",
        ])
    }

    func testNothingWasSent() {
        XCTAssertEqual(message(events: 3, neverSent: 3).last,
                       "None of them was sent. This phone holds the only copies, and the archive never gets them.")
        XCTAssertEqual(message(events: 1, neverSent: 1).last,
                       "It was never sent. This phone holds the only copy, and the archive never gets it.")
    }

    func testUnconfirmedEventsMayExistOnlyHere() {
        XCTAssertEqual(message(events: 12, neverSent: 2, unconfirmed: 3), [
            consequence,
            "Its 12 events on this phone go too, once the server has the deletion.",
            "2 of them were never sent. This phone holds the only copies, and the archive never gets them.",
            "The server has not confirmed 3 of them, so this phone may hold the only copy.",
        ])
        XCTAssertEqual(message(events: 1, unconfirmed: 1).last,
                       "The server has not confirmed it, so this phone may hold the only copy.")
    }
}
