import XCTest
@testable import BasicEventProducer

/// Persistence of the LLM model choice. Uses an isolated UserDefaults suite so
/// it never touches real app defaults.
final class AppSettingsLLMTests: XCTestCase {
    private func makeDefaults() -> UserDefaults {
        let suite = "AppSettingsLLMTests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        return defaults
    }

    func testDefaultsToOnDevice() {
        XCTAssertEqual(AppSettings(defaults: makeDefaults()).llmModel, .onDevice)
    }

    func testLLMModelPersistsAcrossReload() {
        let defaults = makeDefaults()
        AppSettings(defaults: defaults).llmModel = .appleCloud
        XCTAssertEqual(AppSettings(defaults: defaults).llmModel, .appleCloud)
    }
}
