import Foundation

/// Which events can be changed after capture. Mirrors `canEditText`,
/// `canDelete`, `canMove` and `canClearPlace` in
/// services/shared/src/revisions.ts; change both together.
extension EventType {
    /// A change to another event, named by `targetEventId` in its metadata.
    var isRevision: Bool { self == .eventEdit || self == .eventDelete }

    /// A change to what was captured before: an edit or deletion of one event,
    /// or the deletion of a whole trip.
    var isChange: Bool { isRevision || self == .tripDelete }

    var canEditText: Bool {
        switch self {
        case .note, .location, .photo, .video, .audio, .workout, .tripStart, .tripSummary: return true
        case .locationStream, .bluetooth, .sensorSnapshot, .llm, .tripEnd,
             .tripPause, .tripResume, .eventEdit, .eventDelete, .tripDelete: return false
        }
    }

    var canDelete: Bool {
        switch self {
        case .tripStart, .tripEnd, .eventEdit, .eventDelete, .tripDelete: return false
        default: return true
        }
    }

    /// Content events and single positions can be given a new time and place.
    /// Trip markers set the trip's dates, and stream fixes, readings and model
    /// exchanges keep the time and place they were recorded with.
    var canMove: Bool {
        switch self {
        case .note, .location, .photo, .video, .audio, .workout: return true
        case .locationStream, .bluetooth, .sensorSnapshot, .llm, .tripStart, .tripEnd, .tripSummary,
             .tripPause, .tripResume, .eventEdit, .eventDelete, .tripDelete: return false
        }
    }

    /// A `location` event is a position, so it can move but not lose its place.
    var canClearPlace: Bool { canMove && self != .location }

    /// The metadata entries that follow the text: a note's length figures and
    /// a trip's name.
    func metadata(derivedFrom text: String) -> [String: JSONValue] {
        switch self {
        case .note: return NoteMetrics.metadata(for: text)
        case .tripStart: return ["name": .string(text)]
        default: return [:]
        }
    }
}

extension Event {
    /// False only when no upload was ever tried. A failed upload may still have
    /// arrived, for example when the reply was lost.
    var mayHaveReachedServer: Bool { status != .pending || lastAttemptAt != nil }

    /// The event that an `event_delete` removes. Nil for every other type.
    var deletedEventID: UUID? {
        guard type == .eventDelete, case .string(let id)? = metadata["targetEventId"] else { return nil }
        return UUID(uuidString: id)
    }

    /// Replace the text, along with the metadata derived from it.
    func applyText(_ newText: String) {
        text = newText.isEmpty ? nil : newText
        metadata.merge(type.metadata(derivedFrom: newText)) { _, new in new }
    }

    /// Replace the coordinates, or remove them, along with the readings of
    /// the fix they came from.
    func applyPlace(_ place: EventChanges.Place) {
        metadata = PlaceEdit.metadata(metadata, movedTo: place)
    }
}
