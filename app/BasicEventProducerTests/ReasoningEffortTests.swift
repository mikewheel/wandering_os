import XCTest
@testable import BasicEventProducer

/// Pure reasoning-effort logic used by the LLM picker + event metadata.
final class ReasoningEffortTests: XCTestCase {
    func testRawValueRoundTrips() {
        for effort in ReasoningEffort.allCases {
            XCTAssertEqual(ReasoningEffort(rawValue: effort.rawValue), effort)
        }
    }

    func testDefaultIsModerate() {
        XCTAssertEqual(ReasoningEffort.default, .moderate)
    }

    func testCasesInOrder() {
        XCTAssertEqual(ReasoningEffort.allCases, [.light, .moderate, .deep])
    }
}
