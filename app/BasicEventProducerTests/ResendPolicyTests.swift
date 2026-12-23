import XCTest
@testable import BasicEventProducer

/// Which unsent events go out without a tap, in what order, and when to look again.
final class ResendPolicyTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 10_000)

    private func policy(autoSend: Bool = true, hasEndpoint: Bool = true,
                        isOnline: Bool = true, isExpensive: Bool = false,
                        wifiOnly: Bool = false, pausedUntil: Date? = nil) -> ResendPolicy {
        ResendPolicy(autoSend: autoSend, hasEndpoint: hasEndpoint,
                     network: NetworkStatus(isOnline: isOnline, isExpensive: isExpensive),
                     wifiOnlyLargeAttachments: wifiOnly, pausedUntil: pausedUntil)
    }

    private func item(age: TimeInterval = 0, attempts: Int = 0, rejected: Bool = false,
                      bytes: Int? = nil, notBefore: Date? = nil) -> ResendPolicy.Item {
        ResendPolicy.Item(id: UUID(), createdAt: now.addingTimeInterval(-age), attemptCount: attempts,
                          isRejected: rejected, attachmentBytes: bytes, notBefore: notBefore)
    }

    // MARK: What a status code means

    func testRefusalsThatCanNeverSucceedArePermanent() {
        for status in [400, 413, 415, 422] {
            XCTAssertTrue(RetryPolicy.isPermanentRejection(statusCode: status), "\(status)")
        }
        for status in [401, 403, 404, 408, 409, 429, 500, 502, 503, 504] {
            XCTAssertFalse(RetryPolicy.isPermanentRejection(statusCode: status), "\(status)")
        }
    }

    /// Only a refusal, or an error from before there was a connection, proves
    /// that the server does not have the event.
    func testWhatAFailedAttemptSaysAboutTheServerHavingTheEvent() {
        for status in [400, 401, 403, 404, 409, 413, 429] {
            XCTAssertFalse(RetryPolicy.mayHaveArrived(statusCode: status), "\(status)")
        }
        for status in [200, 202, 302, 500, 502, 503, 504] {
            XCTAssertTrue(RetryPolicy.mayHaveArrived(statusCode: status), "\(status)")
        }
        for code in [URLError.Code.cannotFindHost, .dnsLookupFailed, .cannotConnectToHost] {
            XCTAssertFalse(RetryPolicy.mayHaveArrived(after: URLError(code)), "\(code)")
        }
        for code in [URLError.Code.timedOut, .networkConnectionLost, .notConnectedToInternet, .cancelled,
                     .badServerResponse] {
            XCTAssertTrue(RetryPolicy.mayHaveArrived(after: URLError(code)), "\(code)")
        }
        XCTAssertTrue(RetryPolicy.mayHaveArrived(after: ProducerError.badResponse))
    }

    // MARK: Eligibility

    func testNothingIsDueWithoutAutoSendEndpointOrNetwork() {
        let items = [item()]
        XCTAssertEqual(policy().due(items, now: now), items.map(\.id))
        XCTAssertEqual(policy(autoSend: false).due(items, now: now), [])
        XCTAssertEqual(policy(hasEndpoint: false).due(items, now: now), [])
        XCTAssertEqual(policy(isOnline: false).due(items, now: now), [])
        XCTAssertNil(policy(isOnline: false).nextPass(items, now: now), "the network trigger covers it")
    }

    func testRejectedEventsAreNeverDue() {
        let refused = item(attempts: 1, rejected: true)
        XCTAssertEqual(policy().due([refused], now: now), [])
        XCTAssertNil(policy().nextPass([refused], now: now))
    }

    func testBackoffHoldsAnEventUntilItEnds() {
        let waiting = item(attempts: 2, notBefore: now.addingTimeInterval(30))
        XCTAssertEqual(policy().due([waiting], now: now), [])
        XCTAssertEqual(policy().due([waiting], now: now.addingTimeInterval(30)), [waiting.id])
    }

    func testWifiOnlyHoldsLargeAttachmentsOnAnExpensiveNetwork() {
        let large = item(bytes: 3 * 1024 * 1024)
        let small = item(age: 1, bytes: 1024)
        XCTAssertEqual(policy(isExpensive: true, wifiOnly: true).due([large, small], now: now), [small.id])
        XCTAssertEqual(policy(isExpensive: true, wifiOnly: false).due([large], now: now), [large.id])
        XCTAssertEqual(policy(isExpensive: false, wifiOnly: true).due([large], now: now), [large.id])
    }

    func testFreshEventsGoBeforeOnesThatKeepFailing() {
        let stubborn = item(age: 100, attempts: 6)
        let older = item(age: 50)
        let newer = item(age: 10)
        XCTAssertEqual(policy().due([stubborn, newer, older], now: now),
                       [older.id, newer.id, stubborn.id])
    }

    // MARK: When to look again

    func testNextPassIsTheEarliestBackoffEnd() {
        let items = [item(attempts: 1, notBefore: now.addingTimeInterval(90)),
                     item(attempts: 1, notBefore: now.addingTimeInterval(20))]
        XCTAssertEqual(policy().nextPass(items, now: now), now.addingTimeInterval(20))
    }

    func testPauseAfterAFailedPassHoldsEverything() {
        let items = [item(), item(attempts: 1, notBefore: now.addingTimeInterval(5))]
        let paused = policy(pausedUntil: now.addingTimeInterval(60))
        XCTAssertEqual(paused.due(items, now: now), [])
        XCTAssertEqual(paused.nextPass(items, now: now), now.addingTimeInterval(60))
    }

    func testPassesAreAtLeastASecondApart() {
        XCTAssertEqual(policy().nextPass([item()], now: now), now.addingTimeInterval(1))
        XCTAssertNil(policy().nextPass([], now: now))
    }

    // MARK: Network changes worth acting on

    func testOnlyAnImprovedNetworkTriggersWork() {
        let offline = NetworkStatus(isOnline: false, isExpensive: false)
        let cellular = NetworkStatus(isOnline: true, isExpensive: true)
        let wifi = NetworkStatus(isOnline: true, isExpensive: false)
        XCTAssertTrue(cellular.isImprovement(on: offline))
        XCTAssertTrue(wifi.isImprovement(on: cellular))
        XCTAssertFalse(cellular.isImprovement(on: wifi))
        XCTAssertFalse(offline.isImprovement(on: cellular))
        XCTAssertFalse(wifi.isImprovement(on: wifi))
    }
}
