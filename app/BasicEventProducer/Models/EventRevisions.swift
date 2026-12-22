import Foundation

/// Which events can be changed after capture. Mirrors `canEditText` and
/// `canDelete` in services/shared/src/revisions.ts; change both together.
extension EventType {
    /// A change to another event, named by `targetEventId` in its metadata.
    var isRevision: Bool { self == .eventEdit || self == .eventDelete }

    var canEditText: Bool {
        switch self {
        case .note, .location, .photo, .video, .audio, .workout, .tripStart, .tripSummary: return true
        case .locationStream, .bluetooth, .sensorSnapshot, .llm, .tripEnd,
             .tripPause, .tripResume, .eventEdit, .eventDelete: return false
        }
    }

    var canDelete: Bool {
        switch self {
        case .tripStart, .tripEnd, .eventEdit, .eventDelete: return false
        default: return true
        }
    }
}

extension Event {
    /// False only when no upload was ever tried. A failed upload may still have
    /// arrived, for example when the reply was lost.
    var mayHaveReachedServer: Bool { status != .pending || lastAttemptAt != nil }

    /// Replace the text, along with the metadata derived from it.
    func applyText(_ newText: String) {
        text = newText.isEmpty ? nil : newText
        switch type {
        case .note: metadata.merge(NoteMetrics.metadata(for: newText)) { _, new in new }
        case .tripStart: metadata["name"] = .string(newText)
        default: break
        }
    }
}
