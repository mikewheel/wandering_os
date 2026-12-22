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

    // MARK: A request that asks again

    /// "I'm staying here" needs its fix to create the lodging zone. A pause,
    /// resume or end marker, or the End sheet, can ask for a fix meanwhile and
    /// supersede it; the zone's request then asks again, and the marker's
    /// request is the one that ends without a fix.
    func testARequestThatAsksAgainTakesTheSlotBack() async throws {
        let service = LocationService()
        try XCTSkipIf(service.authorizationStatus != .notDetermined,
                      "with authorization undetermined, a request ends only by its timeout or a newer request")

        let lodging = Task { try await service.currentLocationAskingAgain(timeout: 0.5) }
        for _ in 0..<1_000 where !service.hasPendingOneShot { await Task.yield() }
        XCTAssertTrue(service.hasPendingOneShot, "the zone's request never started")

        do {
            _ = try await service.currentLocation(timeout: 5)
            XCTFail("a request cannot succeed while authorization is undetermined")
        } catch {
            XCTAssertEqual(error as? LocationError, .superseded, "the zone's request took the slot back")
        }
        XCTAssertTrue(service.hasPendingOneShot, "the zone's request is waiting again")

        do {
            _ = try await lodging.value
            XCTFail("a request cannot succeed while authorization is undetermined")
        } catch {
            XCTAssertEqual(error as? LocationError, .timedOut)
        }
    }

    func testAskingAgainStopsAtTheFirstOtherOutcome() async throws {
        let fix = CLLocation(latitude: 35.6586, longitude: 139.7454)
        var outcomes: [Result<CLLocation, LocationError>] = [.failure(.superseded), .success(fix)]
        var calls = 0
        let found = try await LocationService.askingAgain(attempts: 5) {
            calls += 1
            return try outcomes.removeFirst().get()
        }
        XCTAssertIdentical(found, fix)
        XCTAssertEqual(calls, 2)

        outcomes = [.failure(.superseded), .failure(.timedOut), .success(fix)]
        calls = 0
        do {
            _ = try await LocationService.askingAgain(attempts: 5) {
                calls += 1
                return try outcomes.removeFirst().get()
            }
            XCTFail("a timeout ends the request")
        } catch {
            XCTAssertEqual(error as? LocationError, .timedOut)
        }
        XCTAssertEqual(calls, 2)
    }

    func testAskingAgainGivesUpAfterItsAttempts() async {
        var calls = 0
        do {
            _ = try await LocationService.askingAgain(attempts: 3) {
                calls += 1
                throw LocationError.superseded
            }
            XCTFail("superseded every time")
        } catch {
            XCTAssertEqual(error as? LocationError, .superseded)
        }
        XCTAssertEqual(calls, 3)
    }

    /// A one-shot that starts under `.notDetermined` arms the auth-change
    /// hook (`pendingOneShot`) and parks on the permission dialog. If the
    /// one-shot then resolves without the dialog being answered (its ~5 s
    /// capture timeout fires, or a newer one-shot supersedes it), the hook
    /// must disarm with it — otherwise a grant seconds or days later fires
    /// an orphan `manager.requestLocation()` radio wake that nobody awaits,
    /// exactly the unrequested wake the §4.9 battery budget forbids.
    func testResolvedOneShotDisarmsThePendingAuthorizationHook() async throws {
        let service = LocationService()
        try XCTSkipIf(service.authorizationStatus != .notDetermined,
                      "the authorization hook is only armed while auth is undetermined")

        do {
            _ = try await service.currentLocation(timeout: 0.1)
            XCTFail("one-shot cannot succeed while authorization is undetermined")
        } catch {
            // Expected: .timedOut (nobody answers the permission dialog).
            // Any failure path must disarm the hook, so don't over-assert.
        }

        XCTAssertFalse(service.hasPendingAuthorizationRequest,
                       "resolved one-shot left the authorization hook armed — "
                       + "a later grant would fire an orphan requestLocation() "
                       + "radio wake with no consumer")
    }
}
