import XCTest
@testable import BasicEventProducer

/// The "Publish while live" switch (PRD §9.3). It is read when a trip starts.
/// Off, the trip's `trip_start` carries `meta.publishWhileLive: false`, and the
/// server holds the trip's page until the trip ends.
@MainActor
final class PublishWhileLiveTests: XCTestCase {
    private var suiteName: String!
    private var defaults: UserDefaults!

    override func setUp() async throws {
        suiteName = "PublishWhileLiveTests-\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suiteName)
    }

    override func tearDown() async throws {
        defaults.removePersistentDomain(forName: suiteName)
    }

    // MARK: The setting

    func testTheSwitchIsOnByDefault() {
        XCTAssertTrue(AppSettings(defaults: defaults).publishWhileLive)
    }

    func testTheSwitchPersists() {
        AppSettings(defaults: defaults).publishWhileLive = false
        XCTAssertFalse(AppSettings(defaults: defaults).publishWhileLive)
        XCTAssertEqual(defaults.object(forKey: "settings.publishWhileLive") as? Bool, false)

        AppSettings(defaults: defaults).publishWhileLive = true
        XCTAssertTrue(AppSettings(defaults: defaults).publishWhileLive)
    }
}
