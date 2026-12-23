import Foundation
import SwiftData

/// A single timestamped event captured on the device.
///
/// Text-ish payloads (note body, caption, LLM prompt/response, transcript) live in
/// `text`; structured data lives in `metadataJSON`; large binaries (images, video,
/// audio, BLE dumps) are written to `BlobStore` and referenced here by filename.
@Model
final class Event {
    @Attribute(.unique) var id: UUID
    var createdAt: Date
    var typeRaw: String
    var statusRaw: String

    var text: String?
    var metadataJSON: String?

    // Trip context (stamped at capture, PRD §3.2 / §4.1).
    var tripId: UUID?
    var streamSessionId: UUID?
    /// Minutes east of UTC at capture time (e.g. -420 for PDT).
    var tzOffsetMin: Int?

    var blobFilename: String?
    var blobMIMEType: String?
    var blobByteCount: Int?
    /// Where the attachment waits in S3 after its upload through a link from
    /// `/v1/uploads`. The event then goes out naming this key, without the file.
    var attachmentUploadKey: String?

    // Delivery bookkeeping.
    var lastAttemptAt: Date?
    var lastError: String?
    var remoteID: String?
    var sentAt: Date?
    /// Consecutive failed delivery attempts — drives exponential backoff (§4.4).
    var attemptCount: Int = 0
    /// The server refused the event for good. Only a tap sends it again, and a
    /// refused deletion of a trip is not sent again at all.
    var isRejected: Bool = false

    /// For an edit or deletion, the event it changes, as the Outbox names it,
    /// and for the deletion of a trip, the trip's name. Stays on the phone.
    var revisionSummary: String?
    /// The event was saved when its trip was already marked deleted, such as
    /// a photo from the library, so the owner's confirmation did not count it.
    /// The event stays on the phone when the server accepts that deletion.
    var savedAfterTripDeletion: Bool = false

    /// The server reported the event deleted, by an `event_delete` that this
    /// phone did not send. The copy here is the only one left to read.
    var deletedOnWebsite: Bool = false

    /// The text, time and place the server has while an edit of the event is
    /// unsent or has no answer (`ServerValues`). Nil when they are the event's
    /// own.
    var serverValuesJSON: String?

    init(type: EventType,
         createdAt: Date = Date(),
         text: String? = nil,
         metadata: [String: JSONValue]? = nil,
         tripId: UUID? = nil,
         streamSessionId: UUID? = nil,
         tzOffsetMin: Int? = nil,
         blobFilename: String? = nil,
         blobMIMEType: String? = nil,
         blobByteCount: Int? = nil) {
        self.id = UUID()
        self.createdAt = createdAt
        self.typeRaw = type.rawValue
        self.statusRaw = EventStatus.pending.rawValue
        self.text = text
        self.metadataJSON = metadata.flatMap(Self.encodeMetadata)
        self.tripId = tripId
        self.streamSessionId = streamSessionId
        self.tzOffsetMin = tzOffsetMin
        self.blobFilename = blobFilename
        self.blobMIMEType = blobMIMEType
        self.blobByteCount = blobByteCount
    }
}

extension Event {
    var type: EventType { EventType(rawValue: typeRaw) ?? .note }

    var status: EventStatus {
        get { EventStatus(rawValue: statusRaw) ?? .pending }
        set { statusRaw = newValue.rawValue }
    }

    var metadata: [String: JSONValue] {
        get { Self.decodeMetadata(metadataJSON) }
        set { metadataJSON = newValue.isEmpty ? nil : Self.encodeMetadata(newValue) }
    }

    var metadataPretty: String { JSONValue.prettyJSON(metadata) }

    var hasBlob: Bool { blobFilename != nil }

    /// The id as the server knows it, the envelope's `eventId`, which the
    /// server's logs carry.
    var wireID: String { id.uuidString.lowercased() }

    /// False once the event is deleted, when its properties can no longer be read.
    var isStored: Bool { modelContext != nil && !isDeleted }

    var isImage: Bool { blobMIMEType?.hasPrefix("image/") ?? false }

    static func encodeMetadata(_ dict: [String: JSONValue]) -> String? {
        guard !dict.isEmpty,
              let data = try? JSONEncoder().encode(dict) else { return nil }
        return String(data: data, encoding: .utf8)
    }

    static func decodeMetadata(_ json: String?) -> [String: JSONValue] {
        guard let json, let data = json.data(using: .utf8),
              let dict = try? JSONDecoder().decode([String: JSONValue].self, from: data)
        else { return [:] }
        return dict
    }
}
