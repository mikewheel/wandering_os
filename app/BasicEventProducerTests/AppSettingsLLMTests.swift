import XCTest
@testable import BasicEventProducer

/// Persistence of the LLM model choice + Anthropic key. Uses an isolated
/// UserDefaults suite so it never touches real app defaults.
final class AppSettingsLLMTests: XCTestCase {
    private func makeDefaults() -> UserDefaults {
        let suite = "AppSettingsLLMTests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        return defaults
    }

    func testDefaultsToOnDeviceWithNoKey() {
        let settings = AppSettings(defaults: makeDefaults())
        XCTAssertEqual(settings.llmModel, .onDevice)
        XCTAssertEqual(settings.anthropicAPIKey, "")
    }

    func testLLMModelPersistsAcrossReload() {
        let defaults = makeDefaults()
        AppSettings(defaults: defaults).llmModel = .claude
        XCTAssertEqual(AppSettings(defaults: defaults).llmModel, .claude)
    }

    func testAnthropicKeyPersistsAcrossReload() {
        let defaults = makeDefaults()
        AppSettings(defaults: defaults).anthropicAPIKey = "sk-ant-example"
        XCTAssertEqual(AppSettings(defaults: defaults).anthropicAPIKey, "sk-ant-example")
    }
}
