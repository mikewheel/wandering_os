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
// on-device backend — the enhanced providers simply report `.unavailable` there.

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

/// Apple's server model over Private Cloud Compute. iOS 27+.
///
/// NOTE: `PrivateCloudComputeLanguageModel` is the type name reported by the
/// WWDC 26 write-ups; it could not be confirmed against Apple's published docs.
/// Verify against the Xcode 27 SDK and rename if Apple shipped it differently —
/// this is the one symbol in the refactor I'm not certain of.
@available(iOS 27, *)
@MainActor
struct AppleCloudBackend: LLMBackend {
    func availability() -> LLMAvailability {
        // Gate on the same Apple Intelligence eligibility as the on-device model.
        OnDeviceBackend().availability()
    }

    func respond(to prompt: String, instructions: String) async throws -> String {
        let model = PrivateCloudComputeLanguageModel()
        return try await Self.run(prompt: prompt, instructions: instructions, model: model)
    }

    private static func run(prompt: String, instructions: String, model: some LanguageModel) async throws -> String {
        let trimmed = instructions.trimmingCharacters(in: .whitespacesAndNewlines)
        let session = trimmed.isEmpty
            ? LanguageModelSession(model: model)
            : LanguageModelSession(model: model, instructions: trimmed)
        return try await session.respond(to: prompt).content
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
        let trimmed = instructions.trimmingCharacters(in: .whitespacesAndNewlines)
        let session = trimmed.isEmpty
            ? LanguageModelSession(model: model)
            : LanguageModelSession(model: model, instructions: trimmed)
        return try await session.respond(to: prompt).content
    }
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
