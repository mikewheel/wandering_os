import Foundation

/// A selectable model backend for the LLM feature.
///
/// Deliberately free of any `FoundationModels` import so selection, persistence
/// and event-metadata logic stay unit-testable without the framework. The
/// concrete models live in `LLMBackends.swift`; the Apple-cloud backend is gated
/// to the iOS 27 SDK there.
enum ModelChoice: String, Codable, CaseIterable, Identifiable, Sendable {
    /// Apple's on-device model. Works on iOS 26+ (needs Apple Intelligence).
    case onDevice
    /// Apple's server model over Private Cloud Compute. iOS 27+.
    case appleCloud

    var id: String { rawValue }

    /// Stable identifier recorded in the `.llm` event metadata `model` field.
    /// Changing the *value* keeps the frozen `.llm` envelope shape intact.
    var metadataID: String {
        switch self {
        case .onDevice:   return "apple.on-device"
        case .appleCloud: return "apple.private-cloud-compute"
        }
    }

    var label: String {
        switch self {
        case .onDevice:   return "On-device"
        case .appleCloud: return "Apple cloud"
        }
    }

    var subtitle: String {
        switch self {
        case .onDevice:   return "Private · offline · fast · lightweight"
        case .appleCloud: return "Private Cloud Compute · larger Apple model"
        }
    }

    /// Requires the iOS 27 server-side model API. `onDevice` runs on iOS 26 too.
    var requiresIOS27: Bool {
        switch self {
        case .onDevice:   return false
        case .appleCloud: return true
        }
    }

    static let `default`: ModelChoice = .onDevice
}
