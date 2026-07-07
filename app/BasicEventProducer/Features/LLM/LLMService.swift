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

/// A model response plus best-effort telemetry about how it was produced.
struct LLMResponse: Sendable {
    var content: String
    /// The model ran an explicit reasoning pass — an iOS 27 `.reasoning`
    /// transcript entry appeared. Always false on iOS 26 or when it didn't reason.
    var didReason: Bool = false
    /// How many reasoning segments the model emitted — a rough "how much it
    /// thought" signal. 0 when it didn't reason.
    var reasoningSegments: Int = 0
}

/// A concrete model backend (on-device or Apple cloud).
@MainActor
protocol LLMBackend {
    func availability() -> LLMAvailability
    func respond(to prompt: String, instructions: String, reasoning: ReasoningEffort) async throws -> LLMResponse
}

/// Coordinates the LLM feature: maps a `ModelChoice` to a backend, reports its
/// availability, and runs a prompt.
///
/// On-device works on iOS 26+. Apple cloud (Private Cloud Compute) needs the
/// iOS 27 SDK and is compiled in only on Xcode 27+ (see `LLMBackends.swift`); on
/// an older toolchain, or on an iOS 26 device, it reports `.unavailable` and the
/// UI degrades gracefully. The reasoning level is likewise honoured only on the
/// iOS 27 path — on iOS 26 the request runs without it.
@MainActor
final class LLMService {
    func availability(for choice: ModelChoice) -> LLMAvailability {
        guard let backend = makeBackend(for: choice) else {
            return .unavailable(Self.unwiredReason(for: choice))
        }
        return backend.availability()
    }

    func respond(to prompt: String, instructions: String, using choice: ModelChoice,
                 reasoning: ReasoningEffort) async throws -> LLMResponse {
        guard let backend = makeBackend(for: choice) else {
            throw LLMError.unavailable(Self.unwiredReason(for: choice))
        }
        return try await backend.respond(to: prompt, instructions: instructions, reasoning: reasoning)
    }

    private func makeBackend(for choice: ModelChoice) -> LLMBackend? {
        switch choice {
        case .onDevice:
            return OnDeviceBackend()
        case .appleCloud:
            return Self.makeEnhancedBackend(for: choice)
        }
    }

    private static func unwiredReason(for choice: ModelChoice) -> String {
        switch choice {
        case .appleCloud:
            return "Apple cloud needs iOS 27, built with Xcode 27."
        case .onDevice:
            return "The on-device model is unavailable."
        }
    }
}
