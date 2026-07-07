import XCTest
@testable import BasicEventProducer

/// Pure selection/persistence/metadata logic for the LLM model picker. No
/// FoundationModels dependency, so this runs on any toolchain.
final class ModelChoiceTests: XCTestCase {
    func testRawValueRoundTrips() {
        for choice in ModelChoice.allCases {
            XCTAssertEqual(ModelChoice(rawValue: choice.rawValue), choice)
        }
    }

    func testDefaultIsOnDevice() {
        XCTAssertEqual(ModelChoice.default, .onDevice)
    }

    func testOnlyOnDeviceRunsOniOS26() {
        XCTAssertFalse(ModelChoice.onDevice.requiresIOS27)
        for choice: ModelChoice in [.appleCloud, .claude, .gemini] {
            XCTAssertTrue(choice.requiresIOS27, "\(choice) should require iOS 27")
        }
    }

    func testAPIKeyRequiredOnlyForThirdParty() {
        XCTAssertTrue(ModelChoice.claude.requiresAPIKey)
        XCTAssertTrue(ModelChoice.gemini.requiresAPIKey)
        XCTAssertFalse(ModelChoice.onDevice.requiresAPIKey)
        XCTAssertFalse(ModelChoice.appleCloud.requiresAPIKey)
    }

    func testAppleIntelligenceBackends() {
        XCTAssertTrue(ModelChoice.onDevice.usesAppleIntelligence)
        XCTAssertTrue(ModelChoice.appleCloud.usesAppleIntelligence)
        XCTAssertFalse(ModelChoice.claude.usesAppleIntelligence)
        XCTAssertFalse(ModelChoice.gemini.usesAppleIntelligence)
    }

    func testGeminiNotYetImplemented() {
        XCTAssertFalse(ModelChoice.gemini.isImplemented)
        for choice: ModelChoice in [.onDevice, .appleCloud, .claude] {
            XCTAssertTrue(choice.isImplemented, "\(choice) should be implemented")
        }
    }

    func testMetadataIDsAreStableAndUnique() {
        let ids = ModelChoice.allCases.map(\.metadataID)
        XCTAssertEqual(Set(ids).count, ids.count, "metadata ids must be unique")
        XCTAssertEqual(ModelChoice.onDevice.metadataID, "apple.on-device")
        XCTAssertEqual(ModelChoice.claude.metadataID, "anthropic.claude")
    }
}
