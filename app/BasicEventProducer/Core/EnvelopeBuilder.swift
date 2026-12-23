import Foundation

/// The canonical PRD §3.2 event envelope (schema 1), sent as the JSON `event`
/// multipart part (or as an element of the `events` batch array).
///
/// An attachment of up to 4 MiB travels as a separate `attachment` multipart
/// part, which carries its filename and content type. A larger one is uploaded
/// to S3 first and named in `attachment`.
struct EnvelopeV1: Codable, Equatable {
    var schema: Int = 1
    let eventId: String
    let type: String
    let createdAt: String
    let tzOffsetMin: Int?
    let tripId: String?
    let streamSessionId: String?
    let text: String?
    let meta: [String: JSONValue]?
    /// The file uploaded through a link from `/v1/uploads`. Left out of the JSON when nil.
    var attachment: UploadedAttachment?
}

/// The `attachment` member of an envelope: where the event's file waits in S3.
/// The API moves it to the event's permanent key and drops the member.
struct UploadedAttachment: Codable, Equatable {
    let uploadKey: String
}

/// Builds canonical envelopes from captured-event fields.
///
/// Pure logic — no SwiftData, no networking — so the wire format is unit-testable
/// (golden JSON snapshot in `EnvelopeBuilderTests`). Canonical `type` names are
/// snake_case (`location_stream`, `sensor_snapshot`, `llm_exchange`); local
/// `EventType` raw values are unchanged so stored events keep decoding.
enum EnvelopeBuilder {
    /// Canonical wire name for a local event type (PRD §3.2).
    static func canonicalType(for type: EventType) -> String {
        switch type {
        case .note: return "note"
        case .location: return "location"
        case .locationStream: return "location_stream"
        case .photo: return "photo"
        case .video: return "video"
        case .audio: return "audio"
        case .bluetooth: return "bluetooth"
        case .sensorSnapshot: return "sensor_snapshot"
        case .llm: return "llm_exchange"
        case .tripStart: return "trip_start"
        case .tripEnd: return "trip_end"
        case .tripSummary: return "trip_summary"
        case .tripPause: return "trip_pause"
        case .tripResume: return "trip_resume"
        case .eventEdit: return "event_edit"
        case .eventDelete: return "event_delete"
        case .tripDelete: return "trip_delete"
        }
    }

    /// Build an envelope from plain values. `eventId` is the event UUID, lowercased.
    static func envelope(eventId: UUID,
                         type: EventType,
                         createdAt: Date,
                         tzOffsetMin: Int?,
                         tripId: UUID? = nil,
                         streamSessionId: UUID? = nil,
                         text: String? = nil,
                         meta: [String: JSONValue] = [:],
                         attachmentUploadKey: String? = nil) -> EnvelopeV1 {
        EnvelopeV1(eventId: eventId.uuidString.lowercased(),
                   type: canonicalType(for: type),
                   createdAt: Formatters.iso(createdAt),
                   tzOffsetMin: tzOffsetMin,
                   tripId: tripId?.uuidString.lowercased(),
                   streamSessionId: streamSessionId?.uuidString.lowercased(),
                   text: text,
                   meta: meta.isEmpty ? nil : meta,
                   attachment: attachmentUploadKey.map(UploadedAttachment.init))
    }

    /// Deterministic JSON for one envelope (sorted keys — stable for tests/dedupe).
    static func encode(_ envelope: EnvelopeV1) throws -> Data {
        try encoder.encode(envelope)
    }

    /// Deterministic JSON array for the `events` batch part (no file parts allowed).
    static func encodeBatch(_ envelopes: [EnvelopeV1]) throws -> Data {
        try encoder.encode(envelopes)
    }

    /// Minutes east of UTC for a capture instant (e.g. -420 for PDT).
    static func tzOffsetMinutes(at date: Date = Date(), in timeZone: TimeZone = .current) -> Int {
        timeZone.secondsFromGMT(for: date) / 60
    }

    private static var encoder: JSONEncoder {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return encoder
    }
}

extension EnvelopeBuilder {
    /// Envelope for a stored outbox event. An unsent edit of the event goes
    /// out by itself, so the envelope has the values without it.
    static func envelope(for event: Event) -> EnvelopeV1 {
        let (text, createdAt, metadata) = event.serverValues?.applied(to: event)
            ?? (event.text, event.createdAt, event.metadata)
        return envelope(eventId: event.id,
                        type: event.type,
                        createdAt: createdAt,
                        tzOffsetMin: event.tzOffsetMin,
                        tripId: event.tripId,
                        streamSessionId: event.streamSessionId,
                        text: text,
                        meta: metadata,
                        attachmentUploadKey: event.attachmentUploadKey)
    }
}
