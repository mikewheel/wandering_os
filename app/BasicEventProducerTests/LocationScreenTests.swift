import CoreLocation
import SwiftUI
import XCTest
@testable import BasicEventProducer

/// "Capture location now", when no fix comes.
@MainActor
final class LocationScreenTests: XCTestCase {
    private var host: ScreenHost!
    private let capture = IndexPath(item: 0, section: 0)
    private let failure = CLError(.locationUnknown)

    override func setUp() async throws {
        host = try ScreenHost()
        try await host.show(NavigationStack { LocationCaptureView() })
    }

    override func tearDown() async throws {
        host.close()
    }

    /// Answers the request that waits for a fix.
    private func answer(_ fix: CLLocation? = nil) async {
        await host.settle(10) { host.location.hasPendingOneShot }
        XCTAssertTrue(host.location.hasPendingOneShot, "nothing asked for a fix")
        let manager = SilentLocationManager(.authorizedWhenInUse)
        if let fix {
            host.location.locationManager(manager, didUpdateLocations: [fix])
        } else {
            host.location.locationManager(manager, didFailWithError: failure)
        }
    }

    private var saysWhy: Bool { host.spoken.contains { $0.label.contains(failure.localizedDescription) } }

    func testTheReasonStaysUntilTheNextTap() async throws {
        try await host.press(row: capture)
        await answer()
        let isShown = await host.says(failure.localizedDescription)
        XCTAssertTrue(isShown)

        try await host.press(row: capture)
        await answer(CLLocation(latitude: 35, longitude: 135))
        await host.settle(10) { !host.fixture.allEvents.isEmpty && !saysWhy }
        XCTAssertEqual(host.fixture.allEvents.map(\.place), [.at(latitude: 35, longitude: 135)])
        XCTAssertFalse(saysWhy)
    }

    /// Such as a note with "Include Location".
    func testAFixThatSomethingElseAskedForSaysNothingHere() async throws {
        let request = Task { try await host.location.currentLocation() }
        await answer()
        let result = await request.result
        XCTAssertThrowsError(try result.get())
        host.location.latest = CLLocation(latitude: 35, longitude: 135)
        let isDrawnAgain = await host.says("Latitude")
        XCTAssertTrue(isDrawnAgain)
        XCTAssertFalse(saysWhy)
    }
}
