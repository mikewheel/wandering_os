import SwiftData
import SwiftUI
import XCTest
@testable import BasicEventProducer

/// Screens left open on events that leave the phone, as a trip's events do
/// once the server has accepted the trip's deletion.
@MainActor
final class RemovedEventScreenTests: XCTestCase {
    private var fixture: StoreFixture!
    private var producer: EventProducer!
    private var tripState: TripStateService!
    private var engine: LocationStreamEngine!
    private var zones: PrivacyZoneStore!
    private var window: UIWindow!
    private let screen = Screen()

    private var store: EventStore { fixture.store }

    /// What the test puts on screen, and whether it is still there.
    @Observable fileprivate final class Screen {
        var pushed: [Int] = []
        var sheetShown = false
    }

    override func setUp() async throws {
        fixture = try StoreFixture()
        fixture.settings.produceURLString = "https://example.test/v1/produce"
        fixture.settings.autoSend = false
        zones = PrivacyZoneStore(settings: fixture.settings, defaults: fixture.defaults,
                                 transport: { _ in throw URLError(.notConnectedToInternet) })
        producer = EventProducer(settings: fixture.settings, store: store,
                                 network: { NetworkStatus(isOnline: true, isExpensive: false) },
                                 transport: { _, _, _ in (Data("{}".utf8), HTTPURLResponse.stub(202)) })
        engine = LocationStreamEngine(settings: fixture.settings, store: store, producer: producer, zones: zones)
        tripState = TripStateService(trips: fixture.trips, client: NoTripStates(), tracking: engine,
                                     producer: producer, defaults: fixture.defaults)
    }

    override func tearDown() async throws {
        window?.isHidden = true
        window = nil
    }

    // MARK: Helpers

    private final class NoTripStates: TripStateFetching {
        func state(of tripId: UUID) async throws -> TripServerState { throw TripStateError.notConfigured }
    }

    private func show(_ content: some View) async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: content
            .environment(fixture.settings)
            .environment(fixture.trips)
            .environment(store)
            .environment(producer)
            .environment(LocationService())
            .environment(engine)
            .environment(zones)
            .environment(tripState)
            .modelContainer(store.context.container))
        window.makeKeyAndVisible()
        await settle { false }
    }

    /// Lets SwiftUI draw until `done`, for up to `seconds`.
    private func settle(_ seconds: TimeInterval = 0.6, until done: () -> Bool) async {
        let end = Date() + seconds
        while !done(), Date() < end { try? await Task.sleep(for: .milliseconds(20)) }
    }

    /// An ended trip with a sent note and a sent stream of three fixes.
    private func endedTrip() -> (trip: TripRecord, note: Event, fixes: [Event]) {
        let trip = fixture.trips.startTrip(named: "Kyoto")
        let note = fixture.attempted(.note, text: "Tea house")
        let session = UUID()
        let fixes = (0..<3).map { index in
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
        await producer.send(deletion)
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
        try await show(Pushed(screen: screen) { _ in EventDetailView(event: note) })
        screen.pushed = [1]
        await settle { false }

        try await delete(trip)
        await settle(10) { screen.pushed.isEmpty }
        XCTAssertEqual(screen.pushed, [])
    }

    func testAStreamSessionsScreenClosesWithTheFixOnTopOfIt() async throws {
        let (trip, _, fixes) = endedTrip()
        try await show(Pushed(screen: screen) { [self] in session(fixes, orFix: $0) })
        screen.pushed = [1]
        await settle { false }
        screen.pushed = [1, 2]
        await settle { false }

        try await delete(trip)
        await settle(10) { screen.pushed.isEmpty }
        XCTAssertEqual(screen.pushed, [])
    }

    func testDeletingOneFixGoesBackToItsSession() async throws {
        let (_, _, fixes) = endedTrip()
        try await show(Pushed(screen: screen) { [self] in session(fixes, orFix: $0) })
        screen.pushed = [1]
        await settle { false }
        screen.pushed = [1, 2]
        await settle { false }

        store.delete(fixes[0])
        await settle(10) { screen.pushed.count < 2 }
        await settle { false }   // closing the session's screen as well would come now
        XCTAssertEqual(screen.pushed, [1])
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
        try await show(Presented(screen: screen) { EditEventSheet(event: note) })
        screen.sheetShown = true
        await settle(1) { false }

        try await delete(trip)
        await settle(10) { !screen.sheetShown }
        XCTAssertFalse(screen.sheetShown)
    }

    func testTheEditSheetClosesWithTheScreenUnderIt() async throws {
        let (trip, note, _) = endedTrip()
        try await show(Pushed(screen: screen) { [screen] _ in
            WhileStored([note]) { Presented(screen: screen) { EditEventSheet(event: note) } }
        })
        screen.pushed = [1]
        await settle { false }
        screen.sheetShown = true
        await settle(1) { false }

        try await delete(trip)
        await settle(10) { screen.pushed.isEmpty && !screen.sheetShown }
        XCTAssertEqual(screen.pushed, [])
        XCTAssertFalse(screen.sheetShown)
    }

    func testTheOutboxStaysUp() async throws {
        let (trip, _, _) = endedTrip()
        try await show(OutboxView())
        try await delete(trip)
        await settle(1) { false }
        XCTAssertNotNil(window.rootViewController)
    }
}
