import SwiftData
import SwiftUI
import XCTest
@testable import BasicEventProducer

/// Screens left open on events that leave the phone, as a trip's events do
/// once the server has accepted the trip's deletion.
@MainActor
final class RemovedEventScreenTests: XCTestCase {
    private var host: ScreenHost!
    private let screen = Screen()

    private var fixture: StoreFixture { host.fixture }
    private var store: EventStore { host.fixture.store }

    /// What the test puts on screen, and whether it is still there.
    @Observable fileprivate final class Screen {
        var pushed: [Int] = []
        var sheetShown = false
    }

    override func setUp() async throws {
        host = try ScreenHost()
        fixture.settings.autoSend = false
    }

    override func tearDown() async throws { host.close() }

    // MARK: Helpers

    /// An ended trip with a sent note and, before it, a sent stream of three fixes.
    private func endedTrip() -> (trip: TripRecord, note: Event, fixes: [Event]) {
        let trip = fixture.trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let note = fixture.attempted(.note, text: "Tea house")
        let session = UUID()
        let fixes = (1...3).map { index in
            let fix = store.create(type: .locationStream,
                                   createdAt: Date(timeIntervalSinceNow: -Double(index)),
                                   metadata: ["lat": .double(35 + Double(index) / 100), "lon": .double(135)],
                                   streamSessionId: session)
            fix.status = .sent
            return fix
        }
        fixture.trips.endTrip()
        store.save()
        return (trip, note, fixes)
    }

    /// The owner deletes the trip and the server accepts.
    private func delete(_ trip: TripRecord) async throws {
        let deletion = try XCTUnwrap(store.deleteTrip(trip.id))
        await host.producer.send(deletion)
        XCTAssertEqual(deletion.status, .sent)
        XCTAssertEqual(fixture.allEvents.filter { $0.tripId == trip.id }.map(\.id), [deletion.id])
    }

    /// A navigation stack with one screen per number in `screen.pushed`.
    fileprivate struct Pushed<Content: View>: View {
        @Bindable var screen: Screen
        @ViewBuilder let content: (Int) -> Content

        var body: some View {
            NavigationStack(path: $screen.pushed) {
                Text("List").navigationDestination(for: Int.self) { content($0) }
            }
        }
    }

    fileprivate struct Presented<Content: View>: View {
        @Bindable var screen: Screen
        @ViewBuilder let content: () -> Content

        var body: some View {
            Text("Detail").sheet(isPresented: $screen.sheetShown) { content() }
        }
    }

    // MARK: Tests

    func testAnEventsScreenCloses() async throws {
        let (trip, note, _) = endedTrip()
        try await host.show(Pushed(screen: screen) { _ in EventDetailView(event: note) })
        screen.pushed = [1]
        await host.settle { false }

        try await delete(trip)
        await host.settle(10) { screen.pushed.isEmpty }
        XCTAssertEqual(screen.pushed, [])
    }

    func testAStreamSessionsScreenClosesWithTheFixOnTopOfIt() async throws {
        let (trip, _, fixes) = endedTrip()
        try await host.show(Pushed(screen: screen) { [self] in session(fixes, orFix: $0) })
        screen.pushed = [1]
        await host.settle { false }
        screen.pushed = [1, 2]
        await host.settle { false }

        try await delete(trip)
        await host.settle(10) { screen.pushed.isEmpty }
        XCTAssertEqual(screen.pushed, [])
    }

    func testDeletingOneFixGoesBackToItsSession() async throws {
        let (_, _, fixes) = endedTrip()
        try await host.show(Pushed(screen: screen) { [self] in session(fixes, orFix: $0) })
        screen.pushed = [1]
        await host.settle { false }
        screen.pushed = [1, 2]
        await host.settle { false }

        store.delete(fixes[0])
        await host.settle(10) { screen.pushed.count < 2 }
        await host.settle { false }   // closing the session's screen as well would come now
        XCTAssertEqual(screen.pushed, [1])
        XCTAssertEqual(host.rowCounts.last, 2, "the session lists the fixes that are left")
    }

    @ViewBuilder private func session(_ fixes: [Event], orFix index: Int) -> some View {
        if index == 1 {
            StreamSessionDetailView(session: StreamSessionGroup(id: "session", events: fixes))
        } else if let fix = fixes.first(where: \.isStored) {
            EventDetailView(event: fix)
        }
    }

    func testTheEditSheetCloses() async throws {
        let (trip, note, _) = endedTrip()
        try await host.show(Presented(screen: screen) { EditEventSheet(event: note) })
        screen.sheetShown = true
        await host.settle(1) { false }

        try await delete(trip)
        await host.settle(10) { !screen.sheetShown }
        XCTAssertFalse(screen.sheetShown)
    }

    func testTheEditSheetClosesWithTheScreenUnderIt() async throws {
        let (trip, note, _) = endedTrip()
        try await host.show(Pushed(screen: screen) { [screen] _ in
            WhileStored(note) { Presented(screen: screen) { EditEventSheet(event: note) } }
        })
        screen.pushed = [1]
        await host.settle { false }
        screen.sheetShown = true
        await host.settle(1) { false }

        try await delete(trip)
        await host.settle(10) { screen.pushed.isEmpty && !screen.sheetShown }
        XCTAssertEqual(screen.pushed, [])
        XCTAssertFalse(screen.sheetShown)
    }

    /// The trip's section is open, so its rows are on screen as the events go.
    func testTheOutboxDropsTheRows() async throws {
        _ = fixture.attempted(.note, text: "No trip")
        let (trip, _, _) = endedTrip()
        try await host.show(OutboxView(openSections: [trip.id.uuidString]))
        await host.settle(10) { host.rowCounts == [1, 2, 0] }
        XCTAssertEqual(host.rowCounts, [1, 2, 0], "the trip controls, the trip's note and session, the other note")

        let deletion = try XCTUnwrap(store.deleteTrip(trip.id))
        await host.settle(10) { host.rowCounts.count == 4 }
        XCTAssertEqual(host.rowCounts, [1, 1, 2, 0], "the deletion has a row of its own while it waits")

        await host.producer.send(deletion)
        await host.settle(10) { host.rowCounts.count == 2 }
        XCTAssertEqual(host.rowCounts, [1, 0])
    }
}
