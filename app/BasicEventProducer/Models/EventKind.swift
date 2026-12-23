import Foundation

/// The modality of a captured event.
enum EventType: String, Codable, CaseIterable, Sendable {
    case note
    case location
    case locationStream
    case photo
    case video
    case audio
    case bluetooth
    case sensorSnapshot
    case llm
    case workout
    case tripStart
    case tripEnd
    case tripSummary
    case tripPause
    case tripResume
    case eventEdit
    case eventDelete
    case tripDelete

    var label: String {
        switch self {
        case .note: return "Note"
        case .location: return "Location"
        case .locationStream: return "Location (stream)"
        case .photo: return "Photo"
        case .video: return "Video"
        case .audio: return "Audio"
        case .bluetooth: return "Bluetooth"
        case .sensorSnapshot: return "Sensor snapshot"
        case .llm: return "LLM"
        case .workout: return "Workout"
        case .tripStart: return "Trip start"
        case .tripEnd: return "Trip end"
        case .tripSummary: return "Trip summary"
        case .tripPause: return "Trip paused"
        case .tripResume: return "Trip resumed"
        case .eventEdit: return "Edit"
        case .eventDelete: return "Deletion"
        case .tripDelete: return "Trip deletion"
        }
    }

    var systemImage: String {
        switch self {
        case .note: return "text.alignleft"
        case .location: return "location.fill"
        case .locationStream: return "location.north.line.fill"
        case .photo: return "photo"
        case .video: return "video"
        case .audio: return "waveform"
        case .bluetooth: return "dot.radiowaves.right"
        case .sensorSnapshot: return "gauge.with.dots.needle.bottom.50percent"
        case .llm: return "brain"
        case .workout: return "figure.run"
        case .tripStart: return "flag.fill"
        case .tripEnd: return "flag.pattern.checkered"
        case .tripSummary: return "text.book.closed"
        case .tripPause: return "pause.circle"
        case .tripResume: return "play.circle"
        case .eventEdit: return "pencil"
        case .eventDelete: return "trash"
        case .tripDelete: return "trash"
        }
    }
}

/// Delivery status of an event in the local outbox.
enum EventStatus: String, Codable, Sendable {
    /// Captured and stored locally, not yet delivered. This is also the
    /// no-endpoint / auto-send-off fallback state.
    case pending
    case sending
    case sent
    case failed

    var label: String {
        switch self {
        case .pending: return "Pending"
        case .sending: return "Sending…"
        case .sent: return "Sent"
        case .failed: return "Failed"
        }
    }

    var systemImage: String {
        switch self {
        case .pending: return "clock"
        case .sending: return "arrow.up.circle"
        case .sent: return "checkmark.circle.fill"
        case .failed: return "exclamationmark.triangle.fill"
        }
    }
}
