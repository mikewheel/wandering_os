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

// Private Cloud Compute needs the iOS 27 SDK (`PrivateCloudComputeLanguageModel`,
// absent from the iOS 26 SDK). `#if compiler(>=6.4)` is the automatic gate for
// "built with Xcode 27+": the stable Xcode 26 toolchain (Swift 6.3, used by CI)
// skips this block and the app builds on-device-only; Xcode 27 (Swift 6.4)
// compiles it in. Nothing to toggle by hand — it lights up once your toolchain
// (and eventually CI's) is on Xcode 27.
#if compiler(>=6.4)

extension LLMService {
    static func makeEnhancedBackend(for choice: ModelChoice) -> LLMBackend? {
        guard #available(iOS 27, *) else { return nil }
        switch choice {
        case .appleCloud: return AppleCloudBackend()
        case .onDevice:   return nil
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
        let trimmed = instructions.trimmingCharacters(in: .whitespacesAndNewlines)
        let model = PrivateCloudComputeLanguageModel()
        let session = trimmed.isEmpty
            ? LanguageModelSession(model: model)
            : LanguageModelSession(model: model, instructions: trimmed)
        return try await session.respond(to: prompt).content
    }
}

#else

extension LLMService {
    /// Built with a pre-Xcode-27 toolchain (no iOS 27 SDK): only the on-device
    /// backend exists; Apple cloud reports `.unavailable`.
    static func makeEnhancedBackend(for choice: ModelChoice) -> LLMBackend? {
        nil
    }
}

#endif
