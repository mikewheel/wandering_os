import XCTest
@testable import BasicEventProducer

/// PRD §4.3 / §15: flush every 60 s OR 20 fixes OR on any other capture.
final class BatchPolicyTests: XCTestCase {
    private let policy = BatchPolicy()
    private let now = Date(timeIntervalSince1970: 1_000_000)

    // MARK: Empty buffer

    func testEmptyBufferNeverFlushes() {
        for trigger: BatchPolicy.Trigger in [.fixBuffered, .timerTick, .otherEventCaptured] {
            XCTAssertFalse(policy.shouldFlush(trigger: trigger,
                                              bufferedCount: 0,
                                              oldestBufferedAt: nil,
                                              now: now))
        }
    }

    // MARK: Count trigger (20 fixes)

    func testFlushesAtMaxFixes() {
        XCTAssertTrue(policy.shouldFlush(trigger: .fixBuffered,
                                         bufferedCount: 20,
                                         oldestBufferedAt: now,
                                         now: now))
    }

    func testDoesNotFlushBelowMaxFixesAndInterval() {
        XCTAssertFalse(policy.shouldFlush(trigger: .fixBuffered,
                                          bufferedCount: 19,
                                          oldestBufferedAt: now.addingTimeInterval(-59),
                                          now: now))
    }

    // MARK: Age trigger (60 s)

    func testTimerFlushesWhenOldestFixIsSixtySecondsOld() {
        XCTAssertTrue(policy.shouldFlush(trigger: .timerTick,
                                         bufferedCount: 1,
                                         oldestBufferedAt: now.addingTimeInterval(-60),
                                         now: now))
    }

    func testTimerDoesNotFlushBeforeSixtySeconds() {
        XCTAssertFalse(policy.shouldFlush(trigger: .timerTick,
                                          bufferedCount: 5,
                                          oldestBufferedAt: now.addingTimeInterval(-59.9),
                                          now: now))
    }

    func testFixBufferedAlsoHonorsAgeTrigger() {
        XCTAssertTrue(policy.shouldFlush(trigger: .fixBuffered,
                                         bufferedCount: 2,
                                         oldestBufferedAt: now.addingTimeInterval(-61),
                                         now: now))
    }

    // MARK: On-capture trigger

    func testOtherEventCapturedFlushesAnyNonEmptyBuffer() {
        XCTAssertTrue(policy.shouldFlush(trigger: .otherEventCaptured,
                                         bufferedCount: 1,
                                         oldestBufferedAt: now.addingTimeInterval(-1),
                                         now: now))
    }
}
