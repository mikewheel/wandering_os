import CoreLocation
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
    let location = LocationService(manager: SilentLocationManager(.authorizedWhenInUse))
    let engine: LocationStreamEngine
    let zones: PrivacyZoneStore
    let tripState: TripStateService
    let eventState: EventStateService
    let workouts: WorkoutImporter
    /// What the watch has saved to Health.
    let health = FakeWorkoutSource()
    let server: Server
    /// Says what the server has for an event.
    let events = FakeEventServer()
    private var window: UIWindow?

    /// Accepts every event while the phone is online.
    @MainActor
    final class Server {
        var isOnline = true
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

    /// `storedZones` is what the phone finds as its list of privacy zones.
    init(storedZones: Data? = nil) throws {
        let fixture = try StoreFixture()
        if let storedZones { fixture.defaults.set(storedZones, forKey: "privacyZones.list") }
        fixture.settings.produceURLString = "https://example.test/v1/produce"
        let server = Server()
        let zones = PrivacyZoneStore(settings: fixture.settings, defaults: fixture.defaults,
                                     transport: { _ in throw URLError(.notConnectedToInternet) })
        let producer = EventProducer(settings: fixture.settings, store: fixture.store,
                                     network: { NetworkStatus(isOnline: server.isOnline, isExpensive: false) },
                                     transport: { _, body, _ in server.accept(body) })
        let engine = LocationStreamEngine(settings: fixture.settings, store: fixture.store, producer: producer,
                                          zones: zones)
        tripState = TripStateService(trips: fixture.trips, store: fixture.store, client: NoTripStates(),
                                     tracking: engine, producer: producer, defaults: fixture.defaults)
        eventState = EventStateService(store: fixture.store, client: events, tripState: tripState)
        workouts = WorkoutImporter(settings: fixture.settings, trips: fixture.trips, store: fixture.store,
                                   producer: producer, source: health, filter: { zones.filter }, eventState: eventState,
                                   defaults: fixture.defaults)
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
            .environment(eventState)
            .environment(workouts)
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

    /// The rows in each section of the list on screen.
    var rowCounts: [Int] {
        guard let list = views(UICollectionView.self).first else { return [] }
        return (0..<list.numberOfSections).map(list.numberOfItems(inSection:))
    }

    /// How many screens lie on top of each other, the first one included.
    var screenDepth: Int { views(UINavigationBar.self).first?.items?.count ?? 0 }

    /// Whether the back button and a swipe leave the screen in front.
    var hasWayBack: Bool { screenDepth > 1 && navigationItems.last?.hidesBackButton == false }

    /// Whether the tabs at the bottom can be tapped.
    var hasTabBar: Bool {
        guard let window else { return false }
        return views(UITabBar.self).contains { bar in
            !bar.isHidden && bar.alpha > 0 && window.bounds.intersects(bar.convert(bar.bounds, to: window))
        }
    }

    /// Draws the screen at a text size of the phone's settings.
    func setTextSize(_ size: UIContentSizeCategory) { window?.traitOverrides.preferredContentSizeCategory = size }

    /// Taps a tab at the bottom, the leftmost being 0.
    func openTab(_ index: Int) async throws {
        func search(_ controller: UIViewController) -> UITabBarController? {
            (controller as? UITabBarController) ?? controller.children.lazy.compactMap(search).first
        }
        let tabs = try XCTUnwrap(window?.rootViewController.flatMap(search), "no tabs")
        let controller = try XCTUnwrap(tabs.viewControllers?[index])
        guard tabs.delegate?.tabBarController?(tabs, shouldSelect: controller) ?? true else { return }
        tabs.selectedIndex = index
        tabs.delegate?.tabBarController?(tabs, didSelect: controller)
        await settle(1) { false }
    }

    // MARK: What the screen says

    /// The labels VoiceOver reads on screen, and whether each control can be
    /// used. UIKit makes them once accessibility is on for the process. A list
    /// keeps the cells of rows that have gone, hidden, to use them again.
    var spoken: [(label: String, isEnabled: Bool)] {
        _ = Self.accessibility
        func read(_ object: NSObject) -> [(label: String, isEnabled: Bool)] {
            if (object as? UIView)?.isHidden == true { return [] }
            let label = object.accessibilityLabel ?? ""
            let own = label.isEmpty ? [] : [(label, !object.accessibilityTraits.contains(.notEnabled))]
            let count = object.accessibilityElementCount()
            let parts = count > 0 && count != NSNotFound
                ? (0..<count).compactMap { object.accessibilityElement(at: $0) as? NSObject }
                : (object as? UIView)?.subviews ?? []
            return own + parts.flatMap(read)
        }
        return window.map(read) ?? []
    }

    /// Waits for a label with these words.
    func says(_ words: String) async -> Bool {
        await settle(10) { spoken.contains { $0.label.contains(words) } }
        return spoken.contains { $0.label.contains(words) }
    }

    /// Turned on by the first test that reads the screen.
    private static let accessibility: Void = {
        guard let turnOn = dlsym(dlopen("/usr/lib/libAccessibility.dylib", RTLD_NOW),
                                 "_AXSApplicationAccessibilitySetEnabled") else { return }
        unsafeBitCast(turnOn, to: (@convention(c) (Bool) -> Void).self)(true)
    }()

    /// What the first text field on screen holds.
    var enteredText: String? { views(UITextView.self).first?.text }

    /// The time on the first date picker on screen.
    var pickedTime: Date? { views(UIDatePicker.self).first?.date }

    // MARK: What the owner does

    /// Types into the first text field on screen.
    func type(_ text: String) async throws {
        await settle(10) { !views(UITextView.self).isEmpty }
        try XCTUnwrap(views(UITextView.self).first, "no text field").insertText(text)
    }

    /// The buttons at the end of the navigation bars, from both places a
    /// navigation item keeps them. On iOS 26.5 SwiftUI's own are in the groups.
    private var barButtons: [UIBarButtonItem] {
        var buttons: [UIBarButtonItem] = []
        for item in navigationItems {
            buttons += item.rightBarButtonItems ?? []
            for group in item.trailingItemGroups { buttons += group.barButtonItems }
        }
        return buttons
    }

    /// Whether the button at the end of the navigation bar is enabled, or nil
    /// when there is none.
    func isBarButtonEnabled(_ title: String) -> Bool? { barButtons.first { $0.title == title }?.isEnabled }

    /// Whether any button at the end of the navigation bar is enabled.
    var hasEnabledBarButton: Bool { barButtons.contains(where: \.isEnabled) }

    /// Whether a question or a sheet lies on top of the screen.
    var isAsking: Bool { presented != nil }

    /// What stands at the start of the navigation bars.
    var leadingBarItems: [UIBarButtonItem] {
        var found: [UIBarButtonItem] = []
        for item in navigationItems {
            found += item.leftBarButtonItems ?? []
            for group in item.leadingItemGroups { found += group.barButtonItems }
        }
        return found
    }

    private var navigationItems: [UINavigationItem] { views(UINavigationBar.self).flatMap { $0.items ?? [] } }

    /// Waits for the button at the end of the navigation bar to be enabled.
    @discardableResult
    func barButton(_ title: String) async throws -> UIBarButtonItem {
        var button: UIBarButtonItem? { barButtons.first { $0.title == title } }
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

    /// Scrolls the list to a row that may lie below the screen.
    func scroll(to row: IndexPath) async throws {
        var isThere: Bool { rowCounts.indices.contains(row.section) && row.item < rowCounts[row.section] }
        await settle(10) { isThere }
        XCTAssertTrue(isThere, "no row \(row)")
        guard isThere else { return }
        views(UICollectionView.self).first?.scrollToItem(at: row, at: .centeredVertically, animated: false)
        try await form(withRow: row)
    }

    /// Presses the button that makes up a row of the form.
    func press(row: IndexPath) async throws {
        let list = try await form(withRow: row)
        list.delegate?.collectionView?(list, performPrimaryActionForItemAt: row)
    }

    /// Follows the link that makes up a row of a list, and waits until the
    /// screen behind it covers the list.
    func follow(row: IndexPath) async throws {
        let list = try await form(withRow: row)
        list.selectItem(at: row, animated: false, scrollPosition: [])
        list.delegate?.collectionView?(list, didSelectItemAt: row)
        await settle(10) { list.window == nil }
        XCTAssertNil(list.window, "row \(row) leads nowhere")
    }

    /// Goes back to the screen before, as the back button does.
    func goBack() async throws {
        let stack = try XCTUnwrap(views(UINavigationBar.self).first?.delegate as? UINavigationController)
        let left = try XCTUnwrap(stack.popViewController(animated: true), "no screen to go back to")
        await settle(10) { left.viewIfLoaded?.window == nil }
        XCTAssertNil(left.viewIfLoaded?.window)
    }

    /// Swipes a row to the left and presses a button that this uncovers.
    func swipe(_ row: IndexPath, andPress title: String) async throws {
        let list = try await form(withRow: row)
        // UIKit's own, which asks SwiftUI for the buttons as a swipe begins.
        let buttons = NSSelectorFromString("_trailingSwipeActionsConfigurationForIndexPath:")
        XCTAssertTrue(list.collectionViewLayout.responds(to: buttons))
        let swiped = list.collectionViewLayout.perform(buttons, with: row)?.takeUnretainedValue()
        let actions = (swiped as? UISwipeActionsConfiguration)?.actions ?? []
        let button = try XCTUnwrap(actions.first { $0.title == title }, "no button “\(title)”")
        button.handler(button, list) { _ in }
    }

    /// Flips a switch, the topmost being 0, once it can be used.
    func flip(switch index: Int) async throws {
        var found: UISwitch? { switches.dropFirst(index).first }
        await settle(10) { found?.isEnabled == true }
        let toFlip = try XCTUnwrap(found, "no switch \(index)")
        XCTAssertTrue(toFlip.isEnabled, "switch \(index) is disabled")
        toFlip.setOn(!toFlip.isOn, animated: false)
        toFlip.sendActions(for: .valueChanged)
    }

    /// The switches on screen, from the top. A list keeps those of rows that
    /// have gone, in hidden cells.
    private var switches: [UISwitch] {
        views(UISwitch.self)
            .filter { sequence(first: $0 as UIView, next: \.superview).allSatisfy { !$0.isHidden } }
            .sorted { $0.convert(CGPoint.zero, to: nil).y < $1.convert(CGPoint.zero, to: nil).y }
    }

    /// How many menus the screen offers.
    var menuCount: Int { menuButtons.count }

    private var menuButtons: [UIButton] { views(UIButton.self).filter { $0.menu != nil } }

    /// Opens a menu, the topmost being 0, and picks an entry. SwiftUI makes
    /// the entries as the menu opens.
    func pick(_ entry: String, fromMenu index: Int) async throws {
        await settle(10) { menuCount > index }
        let topDown = menuButtons.sorted { $0.convert(CGPoint.zero, to: nil).y < $1.convert(CGPoint.zero, to: nil).y }
        let button = try XCTUnwrap(topDown.dropFirst(index).first, "no menu \(index)")
        var entries: [UIMenuElement] { button.menu?.children ?? [] }
        button.sendActions(for: .menuActionTriggered)
        await settle(10) { !entries.isEmpty }
        let picked = try XCTUnwrap(entries.first { $0.title == entry } as? UIAction, "no entry “\(entry)”")
        picked.performWithSender(button, target: nil)
    }

    private var presented: UIViewController? { window?.rootViewController?.presentedViewController }

    /// Waits for the dialog with this title.
    @discardableResult
    func dialog(_ title: String) async throws -> UIAlertController {
        await settle(10) { presented?.title == title && presented?.isBeingPresented == false }
        let dialog = try XCTUnwrap(presented as? UIAlertController, "no dialog “\(title)”")
        XCTAssertEqual(dialog.title, title)
        return dialog
    }

    /// Presses a button of the dialog with this title, and waits for the
    /// dialog to close.
    func answer(_ title: String, with button: String) async throws {
        let dialog = try await dialog(title)
        let action = try XCTUnwrap(dialog.actions.first { $0.title == button }, "no button “\(button)”")
        // UIKit's own, which closes the dialog and then runs the action.
        let press = NSSelectorFromString("_dismissWithAction:")
        XCTAssertTrue(dialog.responds(to: press))
        dialog.perform(press, with: action)
        await settle(10) { presented !== dialog }
    }

    private func views<V: UIView>(_ type: V.Type) -> [V] {
        func search(_ view: UIView) -> [V] { (view as? V).map { [$0] } ?? view.subviews.flatMap(search) }
        return window.map(search) ?? []
    }
}
