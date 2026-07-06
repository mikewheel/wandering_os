import Foundation
import FoundationModels

enum LLMAvailability {
    case available
    case unavailable(String)
}

/// Wraps Apple's on-device FoundationModels (`SystemLanguageModel`).
/// FoundationModels needs an A17 Pro or M-series chip — the iPhone 12 Pro's
/// A14 is NOT eligible, so there `availability` returns `.unavailable` and
/// the UI degrades gracefully (hardware notes: app/README.md appendix).
@MainActor
final class LLMService {
    static func availability() -> LLMAvailability {
        switch SystemLanguageModel.default.availability {
        case .available:
            return .available
        case .unavailable(let reason):
            return .unavailable(describe(reason))
        @unknown default:
            return .unavailable("On-device model unavailable.")
        }
    }

    private static func describe(_ reason: SystemLanguageModel.Availability.UnavailableReason) -> String {
        switch reason {
        case .deviceNotEligible:
            return "This device isn't eligible for Apple Intelligence (needs A17 Pro / M-series — the iPhone 12 Pro's A14 is not supported)."
        case .appleIntelligenceNotEnabled:
            return "Apple Intelligence is turned off. Enable it in Settings."
        case .modelNotReady:
            return "The model is still downloading or preparing. Try again shortly."
        @unknown default:
            return "On-device model unavailable."
        }
    }

    func respond(to prompt: String, instructions: String) async throws -> String {
        let systemInstructions = instructions.trimmingCharacters(in: .whitespacesAndNewlines)
        let session = LanguageModelSession(
            instructions: systemInstructions.isEmpty ? "You are a helpful assistant." : systemInstructions
        )
        let response = try await session.respond(to: prompt)
        return response.content
    }
}
