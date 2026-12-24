import SwiftUI
import XCTest
@testable import BasicEventProducer

/// Deleting a trip through the Outbox and its dialogs, and discarding the
/// deletion on its own screen.
@MainActor
final class TripDeletionScreenTests: XCTestCase {
    private var host: ScreenHost!

    private var fixture: StoreFixture { host.fixture }
    private var trips: TripManager { host.fixture.trips }

    override func setUp() async throws { host = try ScreenHost() }

    override func tearDown() async throws { host.close() }

    // MARK: Helpers

    /// An ended trip with a sent note.
    private func endedTrip(named name: String) -> TripRecord {
        let trip = trips.startTrip(named: name, publishWhileLive: true)
        _ = fixture.attempted(.note, text: "\(name) note")
        trips.endTrip()
        return trip
    }

    private func events(of trip: TripRecord) -> [Event] {
        fixture.allEvents.filter { $0.tripId == trip.id && $0.type != .tripDelete }
    }

    private var deletions: [Event] { fixture.allEvents.filter { $0.type == .tripDelete } }

    /// Deletes the trip where no request can go out, and returns the deletion.
    private func deleteOffline(_ trip: TripRecord) async throws -> Event {
        host.server.isOnline = false
        await host.producer.deleteTrip(trip.id)?.value
        host.server.isOnline = true
        return try XCTUnwrap(deletions.first)
    }

    // MARK: The Outbox

    func testTheMenuDeletesTheTripOfItsSection() async throws {
        let other = endedTrip(named: "Kyoto")
        let trip = trips.startTrip(named: "Osaka", publishWhileLive: true)
        _ = fixture.attempted(.note, text: "Castle")
        let session = UUID()
        for second in 1...3 {
            fixture.store.create(type: .locationStream, createdAt: Date(timeIntervalSinceNow: Double(-second)),
                                 streamSessionId: session).status = .sent
        }
        fixture.store.create(type: .note, text: "Never sent")
        trips.endTrip()
        try await host.show(OutboxView())

        // The first section holds the trip's unsent note, the second its sent events.
        try await host.pick("Delete trip…", fromMenu: 1)
        let question = try await host.dialog("Delete Osaka?")
        XCTAssertEqual(question.message,
                       TripDeleteConfirmation(name: "Osaka", eventCount: 5, neverSentCount: 1).message)
        try await host.answer("Delete Osaka?", with: "Delete trip")

        await host.settle(10) { events(of: trip).isEmpty }
        XCTAssertEqual(events(of: trip).count, 0)
        XCTAssertEqual(deletions.map(\.tripId), [trip.id])
        XCTAssertEqual(events(of: other).count, 1)
        XCTAssertFalse(trips.isDeleted(other.id))
    }

    func testCancelDeletesNothing() async throws {
        let trip = endedTrip(named: "Kyoto")
        try await host.show(OutboxView())

        try await host.pick("Delete trip…", fromMenu: 0)
        try await host.answer("Delete Kyoto?", with: "Cancel")

        await host.settle { false }
        XCTAssertEqual(deletions.count, 0)
        XCTAssertFalse(trips.isDeleted(trip.id))
        XCTAssertEqual(host.server.requests.count, 0)
    }

    /// The events leave by themselves once the server has the deletion.
    func testNothingIsClearedWhileTheDeletionWaits() async throws {
        let trip = endedTrip(named: "Kyoto")
        try await host.show(OutboxView())
        await host.settle(10) { host.menuCount == 1 }
        XCTAssertEqual(host.menuCount, 1)

        _ = try await deleteOffline(trip)
        await host.settle(10) { host.menuCount == 0 }
        XCTAssertEqual(host.menuCount, 0)
    }

    // MARK: The deletion's screen

    func testDiscardingTheDeletionSendsTheTripsEvents() async throws {
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let note = fixture.store.create(type: .note, text: "Tea house")
        trips.endTrip()
        let deletion = try await deleteOffline(trip)
        try await host.show(NavigationStack { EventDetailView(event: deletion) })

        try await host.press(row: IndexPath(item: 0, section: 1))
        try await host.answer("Discard this deletion?", with: "Discard deletion")

        await host.settle(10) { note.status == .sent }
        XCTAssertEqual(note.status, .sent)
        XCTAssertEqual(deletions.count, 0)
        XCTAssertEqual(host.server.requests.count, 1)
    }

    /// The deletion goes out while the question is up.
    func testADeletionTheServerMayHaveIsNotDiscarded() async throws {
        let trip = endedTrip(named: "Kyoto")
        let deletion = try await deleteOffline(trip)
        try await host.show(NavigationStack { EventDetailView(event: deletion) })

        try await host.press(row: IndexPath(item: 0, section: 1))
        try await host.dialog("Discard this deletion?")
        deletion.status = .sending
        deletion.lastAttemptAt = Date()
        fixture.store.save()
        try await host.answer("Discard this deletion?", with: "Discard deletion")

        try await host.answer("This deletion can't be discarded", with: "OK")
        XCTAssertEqual(deletions.map(\.id), [deletion.id])
        XCTAssertTrue(trips.isDeleted(trip.id))
    }
}
