import SwiftUI
import XCTest
@testable import BasicEventProducer

/// What the Outbox shows and does on screen for the events that wait.
@MainActor
final class OutboxScreenTests: XCTestCase {
    private var host: ScreenHost!

    private var fixture: StoreFixture { host.fixture }
    private var store: EventStore { host.fixture.store }

    override func setUp() async throws {
        host = try ScreenHost()
        fixture.settings.autoSend = false
    }

    override func tearDown() async throws { host.close() }

    // MARK: Swiping an unsent event

    /// The first row below the controls for the trip.
    private let firstEvent = IndexPath(item: 0, section: 1)

    func testCancelKeepsTheOnlyRowOfASection() async throws {
        let note = store.create(type: .note, text: "Tea house")
        try await host.show(OutboxView())
        await host.settle(10) { host.rowCounts == [1, 1] }

        try await host.swipe(firstEvent, andPress: "Delete")
        try await host.answer("Delete unsent event?", with: "Cancel")

        await host.settle { false }
        XCTAssertEqual(host.rowCounts, [1, 1])
        XCTAssertTrue(note.isStored)
    }

    func testTheSwipedEventGoesOnceTheOwnerConfirms() async throws {
        store.create(type: .note, createdAt: Date(timeIntervalSinceNow: -60), text: "Older")
        store.create(type: .note, text: "Newer")
        try await host.show(OutboxView())
        await host.settle(10) { host.rowCounts == [1, 2] }

        try await host.swipe(firstEvent, andPress: "Delete")
        try await host.dialog("Delete unsent event?")
        XCTAssertEqual(fixture.allEvents.count, 2, "nothing goes before the answer")
        try await host.answer("Delete unsent event?", with: "Delete permanently")

        await host.settle(10) { host.rowCounts == [1, 1] }
        XCTAssertEqual(host.rowCounts, [1, 1])
        XCTAssertEqual(fixture.allEvents.map(\.text), ["Older"])
    }

    func testTheSwipeOnATrackingSessionCountsItsFixes() async throws {
        let session = UUID()
        for second in 1...3 {
            store.create(type: .locationStream, createdAt: Date(timeIntervalSinceNow: Double(-second)),
                         streamSessionId: session)
        }
        try await host.show(OutboxView())
        await host.settle(10) { host.rowCounts == [1, 1] }

        try await host.swipe(firstEvent, andPress: "Delete")
        try await host.answer("Delete unsent events?", with: "Delete 3 events permanently")

        await host.settle(10) { fixture.allEvents.isEmpty }
        XCTAssertEqual(fixture.allEvents.count, 0)
    }
}
