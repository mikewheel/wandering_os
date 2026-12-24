import SwiftUI
import XCTest
@testable import BasicEventProducer

/// A capture saved once the trip its screen opened during has been deleted. It
/// stays with that trip, and so on the phone. Without a trip it would go out
/// and show among the strays on the homepage.
@MainActor
final class LateCaptureTests: XCTestCase {
    private var fixture: StoreFixture!
    private var producer: EventProducer!
    private var requests = 0
    private var window: UIWindow?

    private var store: EventStore { fixture.store }
    private var trips: TripManager { fixture.trips }

    override func setUp() async throws {
        fixture = try StoreFixture()
        fixture.settings.produceURLString = "https://example.test/v1/produce"
        producer = EventProducer(settings: fixture.settings, store: store,
                                 network: { NetworkStatus(isOnline: true, isExpensive: false) },
                                 transport: { [unowned self] _, _, _ in
                                     requests += 1
                                     return (Data("{}".utf8), HTTPURLResponse.stub(202))
                                 })
    }

    override func tearDown() async throws {
        window?.isHidden = true
        window = nil
    }

    /// A note saved by a screen that opened during `trip`, or with no trip.
    private func note(openedDuring trip: TripRecord?) -> Event {
        store.create(type: .note, text: "Tea house", trip: .capture(openedDuring: trip?.id))
    }

    // MARK: The trip of a capture

    func testACaptureStaysWithTheTripDeletedWhileItsScreenWasOpen() async {
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true)
        trips.markDeleted(trip.id)

        let late = note(openedDuring: trip)
        await producer.trySend(late)
        await producer.flushPending()

        XCTAssertEqual(late.tripId, trip.id)
        XCTAssertEqual(late.status, .pending)
        XCTAssertEqual(requests, 0)
    }

    func testARecordedFileStaysWithItToo() throws {
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true)
        trips.markDeleted(trip.id)
        let file = FileManager.default.temporaryDirectory.appending(path: "\(UUID().uuidString).m4a")
        try Data("audio".utf8).write(to: file)

        let memo = try store.create(type: .audio, fileURL: file, mimeType: "audio/mp4",
                                    trip: .capture(openedDuring: trip.id))
        XCTAssertEqual(memo.tripId, trip.id)
        store.delete(memo)
    }

    func testDuringTheTripTheCaptureJoinsIt() {
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true)
        XCTAssertEqual(note(openedDuring: trip).tripId, trip.id)
        XCTAssertEqual(note(openedDuring: nil).tripId, trip.id, "started while the screen was open")
    }

    func testAfterANormalEndTheCaptureHasNoTripAndGoesOut() async {
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true)
        trips.endTrip()

        let late = note(openedDuring: trip)
        await producer.trySend(late)

        XCTAssertNil(late.tripId)
        XCTAssertEqual(late.status, .sent)
    }

    func testWithANewTripUnderWayTheCaptureJoinsThatOne() {
        let deleted = trips.startTrip(named: "Kyoto", publishWhileLive: true)
        trips.markDeleted(deleted.id)
        let ended = trips.startTrip(named: "Nara", publishWhileLive: true)
        trips.endTrip()
        let active = trips.startTrip(named: "Osaka", publishWhileLive: true)

        XCTAssertEqual(note(openedDuring: deleted).tripId, active.id)
        XCTAssertEqual(note(openedDuring: ended).tripId, active.id)
    }

    func testAScreenOpenedWithNoTripSavesWithNoTrip() {
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true)
        trips.markDeleted(trip.id)
        XCTAssertNil(note(openedDuring: nil).tripId)
    }

    /// Ended and deleted on this phone while the screen stayed open.
    func testACaptureSavedWhileTheDeletionWaitsSharesTheTripsFate() async throws {
        fixture.settings.autoSend = false
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true)
        trips.endTrip()
        let first = try XCTUnwrap(store.deleteTrip(trip.id))
        let late = note(openedDuring: trip)
        XCTAssertEqual(late.tripId, trip.id)
        await producer.send(late)
        XCTAssertEqual(late.status, .pending)

        store.delete(first)
        await producer.send(late)
        XCTAssertEqual(late.status, .sent, "the trip came back")

        let second = try XCTUnwrap(store.deleteTrip(trip.id))
        let last = note(openedDuring: trip)
        await producer.send(second)
        XCTAssertEqual(fixture.allEvents.filter { $0.type == .note }.map(\.id), [last.id],
                       "the owner's confirmation did not count it")
    }

    // MARK: The trip a screen opened during

    private struct Probe: View {
        @OpenedTrip private var openedTrip
        @Environment(TripManager.self) private var trips
        let report: (UUID?) -> Void

        var body: some View {
            let _ = report(openedTrip)
            Text(trips.activeTrip?.name ?? "No trip")   // so that it is drawn again as trips change
        }
    }

    /// What the screens on show reported each time they were drawn.
    private var seen: [UUID?] = []

    private func show(_ probe: Probe) async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        try await drawing {
            window?.isHidden = true
            window = UIWindow(windowScene: scene)
            window?.rootViewController = UIHostingController(rootView: probe.environment(trips))
            window?.makeKeyAndVisible()
        }
    }

    /// Makes a change, then waits until a screen has been drawn because of it.
    private func drawing(_ change: () -> Void) async throws {
        let before = seen.count
        change()
        let end = Date() + 10
        while seen.count == before, Date() < end { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertGreaterThan(seen.count, before, "no screen was drawn")
    }

    func testAScreenRemembersTheTripItOpenedDuring() async throws {
        // A NavigationLink makes its destination when the link is drawn, before anyone opens it.
        let screen = Probe { [unowned self] in seen.append($0) }
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true)

        try await show(screen)
        try await drawing { trips.markDeleted(trip.id) }
        try await drawing { trips.startTrip(named: "Osaka", publishWhileLive: true) }
        XCTAssertEqual(Set(seen), [trip.id])

        seen = []
        try await show(Probe { [unowned self] in seen.append($0) })
        XCTAssertEqual(seen.last, trips.activeTrip?.id, "a screen opened later")
    }

    func testAScreenOpenedWithNoTripKeepsNone() async throws {
        try await show(Probe { [unowned self] in seen.append($0) })
        try await drawing { trips.startTrip(named: "Kyoto", publishWhileLive: true) }
        XCTAssertEqual(Set(seen), [nil])
    }
}
