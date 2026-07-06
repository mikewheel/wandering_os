import XCTest
@testable import BasicEventProducer

/// The phone's live-mode switch (`/v1/live`). Covers the two network-free
/// pieces: where the control endpoint URL comes from, and how a raw MSF status
/// maps to the Settings row label.
@MainActor
final class LiveModeTests: XCTestCase {
    private var suiteName: String!
    private var defaults: UserDefaults!

    override func setUp() async throws {
        suiteName = "LiveModeTests-\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suiteName)
    }

    override func tearDown() async throws {
        defaults.removePersistentDomain(forName: suiteName)
    }

    // MARK: liveURL derivation

    func testLiveURLDerivesFromProduceHost() {
        let settings = AppSettings(defaults: defaults)
        settings.produceURLString = "https://api.travel.example.ai/v1/produce"
        // No explicit override → swap the last path component.
        XCTAssertEqual(settings.liveURL?.absoluteString, "https://api.travel.example.ai/v1/live")
    }

    func testExplicitOverrideWins() {
        let settings = AppSettings(defaults: defaults)
        settings.produceURLString = "https://api.travel.example.ai/v1/produce"
        settings.liveURLString = "https://elsewhere.example.com/control/live"
        XCTAssertEqual(settings.liveURL?.absoluteString, "https://elsewhere.example.com/control/live")
    }

    func testNilWhenNeitherConfigured() {
        let settings = AppSettings(defaults: defaults)
        XCTAssertNil(settings.liveURL)
    }

    func testInvalidOverrideFallsBackToDerivation() {
        let settings = AppSettings(defaults: defaults)
        settings.produceURLString = "https://api.travel.example.ai/v1/produce"
        settings.liveURLString = "not a url"
        XCTAssertEqual(settings.liveURL?.absoluteString, "https://api.travel.example.ai/v1/live")
    }

    func testDerivationDropsProduceQueryAndFragment() {
        let settings = AppSettings(defaults: defaults)
        settings.produceURLString = "https://api.travel.example.ai/v1/produce?token=abc#frag"
        XCTAssertEqual(settings.liveURL?.absoluteString, "https://api.travel.example.ai/v1/live")
    }

    func testOverridePersistsAcrossInstances() {
        let first = AppSettings(defaults: defaults)
        first.liveURLString = "https://elsewhere.example.com/control/live"
        let reloaded = AppSettings(defaults: defaults)
        XCTAssertEqual(reloaded.liveURLString, "https://elsewhere.example.com/control/live")
    }

    // MARK: status labels

    func testStatusLabels() {
        XCTAssertTrue(LiveModeService.label(for: "RUNNING").contains("Running"))
        XCTAssertTrue(LiveModeService.label(for: "STARTING").contains("Starting"))
        XCTAssertTrue(LiveModeService.label(for: "STOPPING").contains("Stopping"))
        XCTAssertTrue(LiveModeService.label(for: "READY").contains("Stopped"))
        XCTAssertEqual(LiveModeService.label(for: nil), "Unknown — tap refresh")
        // Unknown/transitional MSF states still render, just title-cased.
        XCTAssertEqual(LiveModeService.label(for: "UPDATING"), "Updating")
    }

    func testEndpointGating() {
        let settings = AppSettings(defaults: defaults)
        let live = LiveModeService(settings: settings)
        XCTAssertFalse(live.hasEndpoint)
        settings.produceURLString = "https://api.travel.example.ai/v1/produce"
        XCTAssertTrue(live.hasEndpoint)
    }
}
