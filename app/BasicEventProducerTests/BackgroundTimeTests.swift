import UIKit
import XCTest
@testable import BasicEventProducer

/// The background task that covers a send is ended once: when the send ends or
/// when iOS calls time, whichever comes first.
@MainActor
final class BackgroundTimeTests: XCTestCase {
    private var began: [String] = []
    private var ended: [UIBackgroundTaskIdentifier] = []
    private var callTime: (@MainActor @Sendable () -> Void)?
    private var granted = UIBackgroundTaskIdentifier(rawValue: 7)
    private var finishWork: CheckedContinuation<Void, Never>?

    /// Stands in for `UIApplication`.
    private var host: BackgroundTime.Host {
        BackgroundTime.Host(
            begin: { [unowned self] name, onExpiry in
                began.append(name)
                callTime = onExpiry
                return granted
            },
            end: { [unowned self] in ended.append($0) })
    }

    /// A send that ends when the test resumes `finishWork`.
    private func unfinishedWork() async -> Task<Void, Never> {
        let work = Task { [unowned self] in await withCheckedContinuation { finishWork = $0 } }
        for _ in 0..<1_000 where finishWork == nil { await Task.yield() }
        return work
    }

    func testTheTaskEndsWhenTheWorkDoes() async {
        let covering = BackgroundTime.cover("Send event", await unfinishedWork(), host: host)
        XCTAssertEqual(began, ["Send event"])
        for _ in 0..<10 { await Task.yield() }
        XCTAssertEqual(ended, [], "held for as long as the send runs")

        finishWork?.resume()
        await covering.value
        XCTAssertEqual(ended, [granted])
    }

    func testTheTaskEndsOnceWhenIOSCallsTimeFirst() async {
        let covering = BackgroundTime.cover("Trip end", await unfinishedWork(), host: host)

        callTime?()
        XCTAssertEqual(ended, [granted], "iOS ends the app when a task outlives its time")

        finishWork?.resume()
        await covering.value
        XCTAssertEqual(ended, [granted], "and the same task is not ended twice")
    }

    func testNothingIsEndedWhenIOSGrantsNoTime() async {
        granted = .invalid
        await BackgroundTime.cover("Send event", Task {}, host: host).value
        XCTAssertEqual(ended, [])
    }
}
