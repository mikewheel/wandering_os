import XCTest
@testable import BasicEventProducer

/// When the Outbox reads the events on the phone. Every reading goes through
/// all of them, and tracking saves one every few seconds.
@MainActor
final class OutboxFeedTests: XCTestCase {
    private var fixture: StoreFixture!
    private var store: EventStore { fixture.store }

    override func setUp() async throws {
        fixture = try StoreFixture()
        fixture.settings.autoSend = false
    }

    /// The texts of the listed events, newest first.
    private func texts(_ feed: OutboxFeed) -> [String?] {
        (feed.listing?.groups ?? []).flatMap { $0.active + $0.sent }.flatMap(OutboxSectioning.events(of:)).map(\.text)
    }

    private func wait(_ what: String, for condition: () -> Bool) async throws {
        let end = Date() + 10
        while !condition(), Date() < end { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertTrue(condition(), what)
    }

    func testSavesAreNotReadWhileTheOutboxIsOffScreen() {
        store.create(type: .note, createdAt: Date(timeIntervalSinceNow: -60), text: "Before")
        let feed = OutboxFeed()
        feed.follow(store, isOnScreen: false)
        XCTAssertNil(feed.listing)

        feed.follow(store, isOnScreen: true)
        XCTAssertEqual(texts(feed), ["Before"])
        XCTAssertEqual(feed.readings, 1)

        feed.follow(store, isOnScreen: false)
        for second in 1...20 {
            store.create(type: .locationStream, createdAt: Date(timeIntervalSinceNow: Double(second - 40)))
        }
        store.create(type: .note, text: "Meanwhile")
        XCTAssertEqual(feed.readings, 1)

        feed.follow(store, isOnScreen: true)
        XCTAssertEqual(feed.readings, 2)
        XCTAssertEqual(texts(feed).compactMap(\.self), ["Meanwhile", "Before"])
        XCTAssertEqual(feed.listing?.pendingCount, 22)
    }

    func testNothingIsReadAgainWhenNothingWasSaved() {
        let feed = OutboxFeed()
        feed.follow(store, isOnScreen: true)
        feed.follow(store, isOnScreen: false)
        feed.follow(store, isOnScreen: true)
        XCTAssertEqual(feed.readings, 1)
    }

    /// The properties of a removed event cannot be read, and its row would.
    func testARemovedEventLeavesTheListAtOnce() {
        let notes = ["Oldest", "Older", "Newest"].enumerated().map { index, text in
            store.create(type: .note, createdAt: Date(timeIntervalSinceNow: Double(index - 60)), text: text)
        }
        let feed = OutboxFeed()
        feed.follow(store, isOnScreen: true)

        store.delete(notes[1])
        XCTAssertEqual(texts(feed), ["Newest", "Oldest"], "right after another reading")

        feed.follow(store, isOnScreen: false)
        store.delete(notes[0])
        XCTAssertEqual(texts(feed), ["Newest"], "while another tab is in front")

        let readings = feed.readings
        for _ in 1...20 { store.create(type: .locationStream) }
        XCTAssertEqual(feed.readings, readings, "the saves after it wait again")
    }

    func testTheSavesDuringARestAreReadTogether() async throws {
        let feed = OutboxFeed(shortestRest: .milliseconds(400))
        feed.follow(store, isOnScreen: true)
        for index in 1...50 { store.create(type: .note, text: "Note \(index)") }
        XCTAssertEqual(feed.readings, 1)

        try await wait("the saves are read after the rest") { feed.listing?.pendingCount == 50 }
        XCTAssertEqual(feed.readings, 2)

        // After a quiet time a save shows without a wait.
        try await Task.sleep(for: .seconds(1))
        store.create(type: .note, text: "Later")
        XCTAssertEqual(feed.readings, 3)
        XCTAssertEqual(feed.listing?.pendingCount, 51)
    }

    func testSavesShortlyAfterOneAnotherShareAReading() async throws {
        let feed = OutboxFeed(shortestRest: .milliseconds(400))
        feed.follow(store, isOnScreen: true)
        for index in 1...10 {
            store.create(type: .note, text: "Note \(index)")
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertLessThanOrEqual(feed.readings, 2)
    }

    /// A phone with many events stays usable while they are read.
    func testTheRestGrowsWithTheReading() async throws {
        for _ in 1...3_000 {
            _ = store.insert(type: .locationStream, createdAt: Date(), text: nil, metadata: nil, trip: .active)
        }
        store.save()
        let feed = OutboxFeed(shortestRest: .milliseconds(1))
        let start = ContinuousClock.now
        feed.follow(store, isOnScreen: true)
        let reading = ContinuousClock.now - start

        store.create(type: .note)
        try await wait("the save is read") { feed.readings == 2 }
        XCTAssertGreaterThan(ContinuousClock.now - start, reading * 4)
    }

    func testTheRestEndsWithoutAReadingOnceTheOutboxIsOffScreen() async throws {
        let feed = OutboxFeed(shortestRest: .milliseconds(100))
        feed.follow(store, isOnScreen: true)
        store.create(type: .note)
        feed.follow(store, isOnScreen: false)
        try await Task.sleep(for: .seconds(1))
        XCTAssertEqual(feed.readings, 1)
    }

    func testEveryRemovalReachesTheListWhileAnotherTabIsInFront() throws {
        let trip = fixture.trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let deleted = fixture.attempted(.note, text: "Deleted everywhere")
        let cleared = fixture.attempted(.note, text: "Cleared")
        _ = fixture.attempted(.note, text: "Of the deleted trip")
        fixture.trips.endTrip()
        let feed = OutboxFeed()
        feed.follow(store, isOnScreen: true)
        feed.follow(store, isOnScreen: false)

        store.deleteEverywhere([deleted])
        XCTAssertEqual(texts(feed).compactMap(\.self), ["Of the deleted trip", "Cleared"])
        store.delete([cleared])
        XCTAssertEqual(texts(feed).compactMap(\.self), ["Of the deleted trip"])

        store.removeTrip(deletedBy: try XCTUnwrap(store.deleteTrip(trip.id)))
        store.save()
        XCTAssertEqual(texts(feed).compactMap(\.self), [])
    }

    /// A route adds up to 300 fixes, all in one save.
    func testTheFixesOfAWorkoutRouteAreReadTogether() async throws {
        let feed = OutboxFeed(shortestRest: .milliseconds(100))
        feed.follow(store, isOnScreen: true)
        try await Task.sleep(for: .seconds(1))
        store.savingOnce {
            for second in 1...300 {
                store.create(type: .locationStream, createdAt: Date(timeIntervalSinceNow: Double(second - 400)))
            }
        }
        XCTAssertEqual(feed.readings, 2)
        XCTAssertEqual(feed.listing?.pendingCount, 300)
    }

    func testATripMarkedDeletedMovesItsRows() throws {
        let trip = fixture.trips.startTrip(named: "Kyoto", publishWhileLive: true)
        store.create(type: .note, text: "Tea house")
        fixture.trips.endTrip()
        let feed = OutboxFeed()
        feed.follow(store, isOnScreen: true)
        XCTAssertEqual(feed.listing?.groups.map(\.active.count), [1])
        XCTAssertEqual(feed.listing?.tripIDs, [trip.id])

        fixture.trips.markDeleted(trip.id)
        feed.deletedTripsChanged()
        XCTAssertEqual(feed.listing?.groups.map(\.active.count), [0])
        XCTAssertEqual(feed.listing?.groups.map(\.sent.count), [1])
        XCTAssertEqual(feed.listing?.pendingCount, 0)
    }

    func testATripMarkedDeletedBehindAnotherTab() {
        let trip = fixture.trips.startTrip(named: "Kyoto", publishWhileLive: true)
        store.create(type: .note, text: "Tea house")
        fixture.trips.endTrip()
        let feed = OutboxFeed()
        feed.follow(store, isOnScreen: true)
        feed.follow(store, isOnScreen: false)

        fixture.trips.markDeleted(trip.id)
        feed.deletedTripsChanged()
        feed.follow(store, isOnScreen: true)
        XCTAssertEqual(feed.listing?.groups.map(\.sent.count), [1])
        XCTAssertEqual(feed.listing?.pendingCount, 0)
    }
}
