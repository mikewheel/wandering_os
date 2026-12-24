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

    /// A note taken while tracking splits the session into two rows.
    func testTheSwipeOnOnePartOfASessionLeavesTheOther() async throws {
        let session = UUID()
        let start = Date(timeIntervalSinceNow: -60)
        for second in 1...3 {
            store.create(type: .locationStream, createdAt: start.addingTimeInterval(Double(second)), streamSessionId: session)
        }
        let note = store.create(type: .note, createdAt: start.addingTimeInterval(4), text: "Tea house")
        let later = (5...6).map { second in
            store.create(type: .locationStream, createdAt: start.addingTimeInterval(Double(second)), streamSessionId: session)
        }
        try await host.show(OutboxView())
        await host.settle(10) { host.rowCounts == [1, 3] }

        try await host.swipe(IndexPath(item: 2, section: 1), andPress: "Delete")
        try await host.answer("Delete unsent events?", with: "Delete 3 events permanently")

        await host.settle(10) { fixture.allEvents.count == 3 }
        XCTAssertEqual(Set(fixture.allEvents.map(\.id)), Set([note.id] + later.map(\.id)))
    }

    // MARK: While another tab is in front

    @Observable fileprivate final class TabState { var isInFront = true }

    /// The Outbox as the app's tabs show it.
    fileprivate struct Tab: View {
        let state: TabState

        var body: some View { OutboxView(isOnScreen: state.isInFront) }
    }

    func testTheOutboxCatchesUpOnceItsTabIsInFront() async throws {
        let tab = TabState()
        store.create(type: .note, createdAt: Date(timeIntervalSinceNow: -60), text: "Older")
        try await host.show(Tab(state: tab))
        await host.settle(10) { host.rowCounts == [1, 1] }

        tab.isInFront = false
        await host.settle { false }
        store.create(type: .note, text: "Newer")
        await host.settle(1) { host.rowCounts != [1, 1] }
        XCTAssertEqual(host.rowCounts, [1, 1])

        tab.isInFront = true
        await host.settle(10) { host.rowCounts == [1, 2] }
        XCTAssertEqual(host.rowCounts, [1, 2])
    }

    /// Every row reads the progress of the uploads, so a change draws them all.
    func testRowsOfRemovedEventsAreNotDrawnAgain() async throws {
        let tab = TabState()
        let notes = ["Older", "Newer"].map { store.create(type: .note, text: $0) }
        try await host.show(Tab(state: tab))
        await host.settle(10) { host.rowCounts == [1, 2] }
        tab.isInFront = false
        await host.settle { false }

        store.delete(notes[0])
        host.producer.uploadProgressed(eventID: notes[1].id, sent: 1, total: 2)
        await host.settle(10) { host.rowCounts == [1, 1] }
        XCTAssertEqual(host.rowCounts, [1, 1])
    }

    /// The screen of an event opened from the Outbox.
    func testAnOpenScreenStaysWhileTheOutboxFollowsAgain() async throws {
        let tab = TabState()
        store.create(type: .note, createdAt: Date(timeIntervalSinceNow: -60), text: "Tea house")
        try await host.show(Tab(state: tab))
        await host.settle(10) { host.rowCounts == [1, 1] }
        try await host.follow(row: firstEvent)
        await host.settle(10) { host.screenDepth == 2 }
        XCTAssertEqual(host.screenDepth, 2)

        tab.isInFront = false
        await host.settle { false }
        store.create(type: .note, text: "Newer")
        tab.isInFront = true
        await host.settle(2) { host.screenDepth != 2 }
        XCTAssertEqual(host.screenDepth, 2)
    }

    @Observable fileprivate final class Phase { var now = ScenePhase.active }

    /// All tabs, as `RootView` tells the Outbox whether it is on screen.
    private struct Tabs: View {
        let phase: Phase

        var body: some View { RootView().environment(\.scenePhase, phase.now) }
    }

    func testTheOutboxFollowsWhileItsTabIsInFrontOfTheOwner() async throws {
        let phase = Phase()
        let inbox = InboxService(settings: fixture.settings, trips: fixture.trips, store: store, producer: host.producer,
                                 defaults: fixture.defaults,
                                 file: URL.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).json"))
        store.create(type: .note, createdAt: Date(timeIntervalSinceNow: -60), text: "Before")
        try await host.show(Tabs(phase: phase).environment(inbox).environment(LiveModeService(settings: fixture.settings)))
        try await host.openTab(1)
        await host.settle(10) { host.rowCounts == [1, 1] }
        XCTAssertEqual(host.rowCounts, [1, 1])

        store.create(type: .note, text: "In front")
        await host.settle(10) { host.rowCounts == [1, 2] }
        XCTAssertEqual(host.rowCounts, [1, 2])

        phase.now = .inactive
        await host.settle(1) { false }
        store.create(type: .note, text: "Under Control Center")
        await host.settle(10) { host.rowCounts == [1, 3] }
        XCTAssertEqual(host.rowCounts, [1, 3])

        phase.now = .background
        await host.settle(1) { false }
        store.create(type: .note, text: "In the background")
        await host.settle(2) { host.rowCounts != [1, 3] }
        XCTAssertEqual(host.rowCounts, [1, 3])

        phase.now = .active
        await host.settle(10) { host.rowCounts == [1, 4] }
        XCTAssertEqual(host.rowCounts, [1, 4])
    }

    /// Nothing is saved when a trip is marked as deleted on another device.
    func testATripDeletedElsewhereMovesItsRowsOnScreen() async throws {
        let trip = fixture.trips.startTrip(named: "Kyoto", publishWhileLive: true)
        store.create(type: .note, text: "Tea house")
        fixture.trips.endTrip()
        try await host.show(OutboxView())
        await host.settle(10) { host.rowCounts == [1, 1] }

        host.tripState.tripDeleted(trip.id)
        await host.settle(10) { host.rowCounts == [1, 0] }
        XCTAssertEqual(host.rowCounts, [1, 0], "it goes to the closed section of the deleted trip")
    }

    func testADeletionThatWaitsAloneIsListed() async throws {
        let note = fixture.attempted(.note, text: "Tea house", status: .sent)
        store.deleteEverywhere([note])
        try await host.show(OutboxView())
        await host.settle(10) { host.rowCounts == [1, 1] }
        XCTAssertEqual(host.rowCounts, [1, 1])
    }

    // MARK: The count of waiting events

    /// At the default text size and the two above it.
    func testTheWholeCountIsShownAndDoesNotLookLikeAButton() async throws {
        let session = UUID()   // one row, however many fixes it has
        for count in [3, 999] {
            for _ in fixture.allEvents.count..<count {
                _ = store.insert(type: .locationStream, createdAt: Date(), text: nil, metadata: nil,
                                 streamSessionId: session, trip: .active)
            }
            store.save()
            try await host.show(OutboxView())
            let text = "\(count) pending"
            var item: UIBarButtonItem? { host.leadingBarItems.first { $0.title == text } }
            var width: CGFloat { item?.customView?.bounds.width ?? 0 }

            for size in [UIContentSizeCategory.large, .extraLarge, .extraExtraLarge] {
                let font = UIFont.preferredFont(forTextStyle: .caption1,
                                                compatibleWith: UITraitCollection(preferredContentSizeCategory: size))
                let whole = (text as NSString).size(withAttributes: [.font: font]).width
                host.setTextSize(size)
                await host.settle(5) { abs(width - whole) < 1 }
                XCTAssertEqual(width, whole, accuracy: 1, "\(text), \(size.rawValue)")
            }
            XCTAssertEqual(item?.hidesSharedBackground, true)
            host.close()
        }
    }
}
