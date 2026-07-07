import Foundation

/// How hard to let the model think. Maps to `ContextOptions.ReasoningLevel` on
/// iOS 27 (the mapping lives in `LLMBackends.swift`, behind the SDK gate). Pure
/// and testable — no FoundationModels import.
enum ReasoningEffort: String, Codable, CaseIterable, Identifiable, Sendable {
    case light
    case moderate
    case deep

    var id: String { rawValue }

    var label: String {
        switch self {
        case .light:    return "Light"
        case .moderate: return "Moderate"
        case .deep:     return "Deep"
        }
    }

    static let `default`: ReasoningEffort = .moderate
}
