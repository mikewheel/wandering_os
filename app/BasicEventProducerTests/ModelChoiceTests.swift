import XCTest
@testable import BasicEventProducer

/// Pure selection/metadata logic for the LLM model picker. No FoundationModels
/// dependency, so this runs on any toolchain.
final class ModelChoiceTests: XCTestCase {
    func testRawValueRoundTrips() {
        for choice in ModelChoice.allCases {
            XCTAssertEqual(ModelChoice(rawValue: choice.rawValue), choice)
        }
    }

    func testDefaultIsOnDevice() {
        XCTAssertEqual(ModelChoice.default, .onDevice)
    }

    func testCasesAreOnDeviceAndAppleCloud() {
        XCTAssertEqual(Set(ModelChoice.allCases), [.onDevice, .appleCloud])
    }

    func testOnlyOnDeviceRunsOniOS26() {
        XCTAssertFalse(ModelChoice.onDevice.requiresIOS27)
        XCTAssertTrue(ModelChoice.appleCloud.requiresIOS27)
    }

    func testMetadataIDsAreStableAndUnique() {
        let ids = ModelChoice.allCases.map(\.metadataID)
        XCTAssertEqual(Set(ids).count, ids.count, "metadata ids must be unique")
        XCTAssertEqual(ModelChoice.onDevice.metadataID, "apple.on-device")
        XCTAssertEqual(ModelChoice.appleCloud.metadataID, "apple.private-cloud-compute")
    }
}
