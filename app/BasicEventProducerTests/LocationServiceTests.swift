import XCTest
import CoreLocation
@testable import BasicEventProducer

/// LocationService one-shot: overlapping requests must never strand a caller.
/// Since "Include Location" (PRD §4.10) every capture's save() can await
/// `currentLocation(timeout:)` — if a second one-shot orphans that pending
/// continuation, save() suspends forever and the capture's content is
/// silently lost. A newer one-shot must therefore *supersede* the pending
/// one: resume it with `.superseded` before taking its place.
@MainActor
final class LocationServiceTests: XCTestCase {
    func testOverlappingOneShotSupersedesThePendingCaller() async throws {
        let service = LocationService()
        try XCTSkipIf(service.authorizationStatus == .denied
                        || service.authorizationStatus == .restricted,
                      "denied auth resolves one-shots synchronously — the overlap can't occur")

        let first = Task { try await service.currentLocation(timeout: 2) }
        // Let the first request install its continuation before the second lands.
        for _ in 0..<1_000 where !service.hasPendingOneShot { await Task.yield() }
        XCTAssertTrue(service.hasPendingOneShot, "first one-shot never suspended")

        let second = Task { try await service.currentLocation(timeout: 0.1) }

        // The first caller must be resumed promptly. Before the fix, the
        // second call overwrote the pending continuation without resuming it
        // AND its generation bump defeated the first call's timeout task —
        // the first caller suspended forever (and with it any capture
        // awaiting a geotag).
        let resumed = expectation(description: "first one-shot resumed")
        let observer = Task { () -> Result<CLLocation, Error> in
            let result = await first.result
            resumed.fulfill()
            return result
        }
        guard await XCTWaiter.fulfillment(of: [resumed], timeout: 5) == .completed else {
            XCTFail("first one-shot was never resumed — a capture awaiting it "
                    + "would hang forever and its content would be silently lost")
            observer.cancel()
            return
        }

        switch await observer.value {
        case .failure(let error):
            XCTAssertEqual(error as? LocationError, .superseded,
                           "pending one-shot should fail as superseded, got \(error)")
        case .success:
            // A real fix raced in before the second request installed — the
            // caller was still resumed, which is the invariant under test.
            break
        }
        // Drain the second one-shot (its 0.1 s timeout resolves it) so no
        // continuation outlives the test.
        _ = await second.result
    }
}
