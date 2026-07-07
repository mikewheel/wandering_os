import Foundation

/// Availability of a selected model backend.
enum LLMAvailability {
    case available
    case unavailable(String)
}

enum LLMError: LocalizedError {
    case unavailable(String)

    var errorDescription: String? {
        switch self {
        case .unavailable(let reason): return reason
        }
    }
}

/// A concrete model backend (on-device, Apple cloud, or a third-party provider).
@MainActor
protocol LLMBackend {
    func availability() -> LLMAvailability
    func respond(to prompt: String, instructions: String) async throws -> String
}

/// Coordinates the LLM feature: maps a `ModelChoice` to a backend, reports its
/// availability, and runs a prompt.
///
/// The on-device path works on iOS 26+ and needs no extra packages. The Apple
/// cloud and Claude paths use the iOS 27 server-side model API and are compiled
/// only when the `ClaudeForFoundationModels` package is present — i.e. when the
/// app is built with the Xcode 27 beta (see `LLMBackends.swift`). Until then they
/// report `.unavailable` and the UI degrades gracefully, exactly as the
/// on-device path already does on ineligible hardware.
@MainActor
final class LLMService {
    /// Anthropic API key for the Claude backend. Injected from `AppSettings`.
    var anthropicAPIKey: String = ""

    func availability(for choice: ModelChoice) -> LLMAvailability {
        guard let backend = makeBackend(for: choice) else {
            return .unavailable(Self.unwiredReason(for: choice))
        }
        return backend.availability()
    }

    func respond(to prompt: String, instructions: String, using choice: ModelChoice) async throws -> String {
        guard let backend = makeBackend(for: choice) else {
            throw LLMError.unavailable(Self.unwiredReason(for: choice))
        }
        return try await backend.respond(to: prompt, instructions: instructions)
    }

    private func makeBackend(for choice: ModelChoice) -> LLMBackend? {
        switch choice {
        case .onDevice:
            return OnDeviceBackend()
        case .appleCloud, .claude, .gemini:
            return Self.makeEnhancedBackend(for: choice, anthropicAPIKey: anthropicAPIKey)
        }
    }

    private static func unwiredReason(for choice: ModelChoice) -> String {
        switch choice {
        case .gemini:
            return "Gemini isn't wired up yet — it needs Google's Foundation Models package."
        case .appleCloud, .claude:
            return "\(choice.label) needs iOS 27 and a build made with the Xcode 27 beta (add the ClaudeForFoundationModels package in Xcode)."
        case .onDevice:
            return "The on-device model is unavailable."
        }
    }
}
