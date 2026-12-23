import SwiftUI
import XCTest
@testable import BasicEventProducer

/// Screens of a phone that cannot read the privacy zones it stored.
@MainActor
final class MissingZonesScreenTests: XCTestCase {
    private var host: ScreenHost!

    override func setUp() async throws {
        host = try ScreenHost(storedZones: Data("[{}]".utf8))
    }

    override func tearDown() async throws {
        host.close()
    }

    func testTheOwnerConfirmsTheListOnThePrivacyZonesScreen() async throws {
        host.fixture.settings.produceURLString = ""   // no sync will bring the zones back
        try await host.show(NavigationStack { PrivacyZonesView() })
        XCTAssertEqual(host.rowCounts.first, 2, "what is missing, and the button")

        try await host.press(row: IndexPath(item: 1, section: 0))
        XCTAssertTrue(host.zones.areKnown)
        await host.settle(10) { host.rowCounts.first == 1 }
        XCTAssertEqual(host.rowCounts.first, 1, "the map comes first again")
    }

    func testThereIsNothingToConfirmBeforeTheSync() async throws {
        try await host.show(NavigationStack { PrivacyZonesView() })
        XCTAssertEqual(host.zones.gap, .unread)
        XCTAssertEqual(host.rowCounts.first, 1, "no button")
    }
}
