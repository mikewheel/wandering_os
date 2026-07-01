import Foundation
import FoundationModels

enum LLMAvailability {
    case available
    case unavailable(String)
}

/// Wraps Apple's on-device FoundationModels (`SystemLanguageModel`).
///
/// Important reality check for this project: Apple Intelligence / FoundationModels
/// requires an A17 Pro or M-series chip. The **iPhone 12 Pro's A14 is not eligible**,
/// so on that device `availability` returns `.unavailable(.deviceNotEligible)` and
/// `respond(to:)` is never reached — the UI degrades gracefully and you can still
/// push the prompt up so the flow is testable. It runs for real on eligible devices.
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
