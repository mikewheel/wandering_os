import XCTest
@testable import BasicEventProducer

/// The event detail screen.
@MainActor
final class EventDetailTests: XCTestCase {
    /// `just trace <eventId>` follows an event through the server's logs, so
    /// every event shows the id it was sent with, including a fix that went
    /// out in a batch and has no remote id.
    func testTheEventIDRowShowsTheEventsOwnID() throws {
        let fixture = try StoreFixture()
        let fix = fixture.attempted(.locationStream, status: .sent)
        XCTAssertNil(fix.remoteID)
        XCTAssertEqual(EventIDRow(event: fix).value, fix.id.uuidString.lowercased())
        XCTAssertEqual(EventIDRow(event: fix).value, EnvelopeBuilder.envelope(for: fix).eventId)
    }
}
