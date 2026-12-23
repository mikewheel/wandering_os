import SwiftData
import SwiftUI
import XCTest
@testable import BasicEventProducer

/// Shows a screen of the app in a window, with the services it reads, and
/// does what the owner would. A press calls what UIKit calls for a tap on the
/// view SwiftUI draws the button with.
@MainActor
final class ScreenHost {
    let fixture: StoreFixture
    let producer: EventProducer
    let location = LocationService()
    let engine: LocationStreamEngine
    let zones: PrivacyZoneStore
    let tripState: TripStateService
    let server: Server
    private(set) var window: UIWindow?

    /// Accepts every event.
    @MainActor
    final class Server {
        /// The body of each request, in order.
        private(set) var requests: [String] = []

        func accept(_ body: Data) -> (Data, URLResponse) {
            requests.append(String(decoding: body, as: UTF8.self))
            return (Data("{}".utf8), HTTPURLResponse.stub(202))
        }
    }

    private final class NoTripStates: TripStateFetching {
        func state(of tripId: UUID) async throws -> TripServerState { throw TripStateError.notConfigured }
    }

    init() throws {
        let fixture = try StoreFixture()
        fixture.settings.produceURLString = "https://example.test/v1/produce"
        let server = Server()
        let zones = PrivacyZoneStore(settings: fixture.settings, defaults: fixture.defaults,
                                     transport: { _ in throw URLError(.notConnectedToInternet) })
        let producer = EventProducer(settings: fixture.settings, store: fixture.store,
                                     network: { NetworkStatus(isOnline: true, isExpensive: false) },
                                     transport: { _, body, _ in server.accept(body) })
        let engine = LocationStreamEngine(settings: fixture.settings, store: fixture.store, producer: producer,
                                          zones: zones)
        tripState = TripStateService(trips: fixture.trips, client: NoTripStates(), tracking: engine,
                                     producer: producer, defaults: fixture.defaults)
        self.fixture = fixture
        self.server = server
        self.zones = zones
        self.producer = producer
        self.engine = engine
    }

    // MARK: The window

    func show(_ content: some View) async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: content
            .environment(fixture.settings)
            .environment(fixture.trips)
            .environment(fixture.store)
            .environment(producer)
            .environment(location)
            .environment(engine)
            .environment(zones)
            .environment(tripState)
            .modelContainer(fixture.store.context.container))
        window.makeKeyAndVisible()
        self.window = window
        await settle { false }
    }

    func close() {
        window?.isHidden = true
        window = nil
    }

    /// Lets SwiftUI draw until `done`, for up to `seconds`.
    func settle(_ seconds: TimeInterval = 0.6, until done: () -> Bool) async {
        let end = Date() + seconds
        while !done(), Date() < end { try? await Task.sleep(for: .milliseconds(20)) }
    }

    // MARK: What the owner does

    /// Types into the first text field on screen.
    func type(_ text: String) async throws {
        await settle(10) { !views(UITextView.self).isEmpty }
        try XCTUnwrap(views(UITextView.self).first, "no text field").insertText(text)
    }

    /// Waits for the button at the end of the navigation bar to be enabled.
    @discardableResult
    func barButton(_ title: String) async throws -> UIBarButtonItem {
        var button: UIBarButtonItem? {
            views(UINavigationBar.self).flatMap { $0.items ?? [] }
                .flatMap { ($0.rightBarButtonItems ?? []) + $0.trailingItemGroups.flatMap(\.barButtonItems) }
                .first { $0.title == title }
        }
        await settle(10) { button?.isEnabled == true }
        let found = try XCTUnwrap(button, "no button “\(title)”")
        XCTAssertTrue(found.isEnabled, "“\(title)” is disabled")
        return found
    }

    func pressBarButton(_ title: String) async throws {
        let button = try await barButton(title)
        UIApplication.shared.sendAction(try XCTUnwrap(button.action), to: button.target, from: button, for: nil)
    }

    /// Waits for a row of the form to be drawn.
    @discardableResult
    func form(withRow row: IndexPath) async throws -> UICollectionView {
        var list: UICollectionView? { views(UICollectionView.self).first { $0.cellForItem(at: row) != nil } }
        await settle(10) { list != nil }
        return try XCTUnwrap(list, "no row \(row)")
    }

    /// Presses the button that makes up a row of the form.
    func press(row: IndexPath) async throws {
        let list = try await form(withRow: row)
        list.delegate?.collectionView?(list, performPrimaryActionForItemAt: row)
    }

    private func views<V: UIView>(_ type: V.Type) -> [V] {
        func search(_ view: UIView) -> [V] { (view as? V).map { [$0] } ?? view.subviews.flatMap(search) }
        return window.map(search) ?? []
    }
}
