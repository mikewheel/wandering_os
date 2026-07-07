import Foundation
import FoundationModels

/// Apple's on-device model (`SystemLanguageModel`). Works on iOS 26+; needs
/// Apple Intelligence enabled on eligible hardware (A17 Pro / M-series — the
/// iPhone 12 Pro's A14 is not supported).
@MainActor
struct OnDeviceBackend: LLMBackend {
    func availability() -> LLMAvailability {
        switch SystemLanguageModel.default.availability {
        case .available:
            return .available
        case .unavailable(let reason):
            return .unavailable(Self.describe(reason))
        @unknown default:
            return .unavailable("On-device model unavailable.")
        }
    }

    func respond(to prompt: String, instructions: String) async throws -> String {
        let trimmed = instructions.trimmingCharacters(in: .whitespacesAndNewlines)
        let session = LanguageModelSession(
            instructions: trimmed.isEmpty ? "You are a helpful assistant." : trimmed
        )
        return try await session.respond(to: prompt).content
    }

    static func describe(_ reason: SystemLanguageModel.Availability.UnavailableReason) -> String {
        switch reason {
        case .deviceNotEligible:
            return "This device isn't eligible for Apple Intelligence (needs A17 Pro / M-series)."
        case .appleIntelligenceNotEnabled:
            return "Apple Intelligence is turned off. Enable it in Settings."
        case .modelNotReady:
            return "The model is still downloading or preparing. Try again shortly."
        @unknown default:
            return "On-device model unavailable."
        }
    }
}

#if canImport(ClaudeForFoundationModels)
import ClaudeForFoundationModels

// The Apple cloud + Claude backends compile only when the
// ClaudeForFoundationModels package is resolved, which requires the Xcode 27
// beta (iOS 27 SDK). This keeps the app buildable on stable Xcode with just the
// on-device backend — the enhanced providers report `.unavailable` there.

extension LLMService {
    static func makeEnhancedBackend(for choice: ModelChoice, anthropicAPIKey: String) -> LLMBackend? {
        guard #available(iOS 27, *) else { return nil }
        switch choice {
        case .appleCloud: return AppleCloudBackend()
        case .claude:     return ClaudeBackend(apiKey: anthropicAPIKey)
        case .onDevice, .gemini: return nil
        }
    }
}

/// Apple's server model over Private Cloud Compute. iOS 27+. Symbols verified
/// against the iOS 27.0 SDK's FoundationModels.swiftinterface.
@available(iOS 27, *)
@MainActor
struct AppleCloudBackend: LLMBackend {
    func availability() -> LLMAvailability {
        switch PrivateCloudComputeLanguageModel().availability {
        case .available:
            return .available
        case .unavailable(let reason):
            switch reason {
            case .deviceNotEligible:
                return .unavailable("This device isn't eligible for Apple Intelligence cloud compute.")
            case .systemNotReady:
                return .unavailable("Apple Intelligence isn't ready yet — check it's enabled in Settings, then retry.")
            @unknown default:
                return .unavailable("Apple cloud model unavailable.")
            }
        }
    }

    func respond(to prompt: String, instructions: String) async throws -> String {
        try await runPrompt(prompt, instructions: instructions, model: PrivateCloudComputeLanguageModel())
    }
}

/// Claude via Anthropic's ClaudeForFoundationModels package. iOS 27+, API key.
///
/// Requests go straight from the device to the Claude API and are billed to the
/// key's Anthropic account. A key bundled into the app is extractable from the
/// binary — development use only; switch to `.proxied` (a back end that adds the
/// credential server-side) before any real release.
@available(iOS 27, *)
@MainActor
struct ClaudeBackend: LLMBackend {
    let apiKey: String

    func availability() -> LLMAvailability {
        apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? .unavailable("Add your Anthropic API key in Settings to use Claude.")
            : .available
    }

    func respond(to prompt: String, instructions: String) async throws -> String {
        let key = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty else { throw LLMError.unavailable("Missing Anthropic API key.") }
        let model = ClaudeLanguageModel(name: .opus4_8, auth: .apiKey(key))
        return try await runPrompt(prompt, instructions: instructions, model: model)
    }
}

/// Shared session run: builds a `LanguageModelSession` for any `LanguageModel`
/// (Apple cloud or Claude) and returns the response text.
@available(iOS 27, *)
@MainActor
private func runPrompt(_ prompt: String, instructions: String, model: some LanguageModel) async throws -> String {
    let trimmed = instructions.trimmingCharacters(in: .whitespacesAndNewlines)
    let session = trimmed.isEmpty
        ? LanguageModelSession(model: model)
        : LanguageModelSession(model: model, instructions: trimmed)
    return try await session.respond(to: prompt).content
}

#else

extension LLMService {
    /// Built without the ClaudeForFoundationModels package (stable Xcode): only
    /// the on-device backend exists; enhanced providers report `.unavailable`.
    static func makeEnhancedBackend(for choice: ModelChoice, anthropicAPIKey: String) -> LLMBackend? {
        nil
    }
}

#endif
