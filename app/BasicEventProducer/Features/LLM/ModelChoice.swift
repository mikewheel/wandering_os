import Foundation

/// A selectable model backend for the LLM feature.
///
/// Deliberately free of any `FoundationModels` import so selection, persistence
/// and event-metadata logic stay unit-testable without the (iOS 27 beta)
/// framework. The concrete model construction lives in `LLMBackends.swift`,
/// gated behind `@available(iOS 27, *)` and the presence of the
/// `ClaudeForFoundationModels` package.
enum ModelChoice: String, Codable, CaseIterable, Identifiable, Sendable {
    /// Apple's on-device model. Works on iOS 26+ (needs Apple Intelligence).
    case onDevice
    /// Apple's server model over Private Cloud Compute. iOS 27+.
    case appleCloud
    /// Claude via Anthropic's ClaudeForFoundationModels package. iOS 27+, API key.
    case claude
    /// Google Gemini. Reserved — pending Google's provider package.
    case gemini

    var id: String { rawValue }

    /// Stable identifier recorded in the `.llm` event metadata `model` field.
    /// Changing the *value* keeps the frozen `.llm` envelope shape intact.
    var metadataID: String {
        switch self {
        case .onDevice:   return "apple.on-device"
        case .appleCloud: return "apple.private-cloud-compute"
        case .claude:     return "anthropic.claude"
        case .gemini:     return "google.gemini"
        }
    }

    var label: String {
        switch self {
        case .onDevice:   return "On-device"
        case .appleCloud: return "Apple cloud"
        case .claude:     return "Claude"
        case .gemini:     return "Gemini"
        }
    }

    var subtitle: String {
        switch self {
        case .onDevice:   return "Private · offline · fast · lightweight"
        case .appleCloud: return "Private Cloud Compute · larger Apple model"
        case .claude:     return "Frontier reasoning · needs API key · billed"
        case .gemini:     return "Coming soon"
        }
    }

    /// Backends that ride on Apple Intelligence (device eligibility + toggle).
    var usesAppleIntelligence: Bool {
        switch self {
        case .onDevice, .appleCloud: return true
        case .claude, .gemini:       return false
        }
    }

    /// Backends that need a user-supplied API key.
    var requiresAPIKey: Bool {
        switch self {
        case .claude, .gemini:       return true
        case .onDevice, .appleCloud: return false
        }
    }

    /// Backends that require the iOS 27 server-side model API. `onDevice` runs
    /// on iOS 26 too.
    var requiresIOS27: Bool {
        switch self {
        case .onDevice:                     return false
        case .appleCloud, .claude, .gemini: return true
        }
    }

    /// Whether a concrete backend exists yet. `gemini` awaits its package.
    var isImplemented: Bool {
        switch self {
        case .onDevice, .appleCloud, .claude: return true
        case .gemini:                         return false
        }
    }

    static let `default`: ModelChoice = .onDevice
}
