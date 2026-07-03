import Foundation

/// The JSON envelope sent as the `event` part of the multipart produce request.
///
/// The binary payload (if any) travels as a separate `blob` multipart part; the
/// `blob` descriptor here tells the server what it is and which field carries it.
struct EventEnvelope: Codable {
    let id: String
    let type: String
    let createdAt: String
    let text: String?
    let metadata: [String: JSONValue]?
    let blob: BlobDescriptor?

    struct BlobDescriptor: Codable {
        let field: String
        let filename: String
        let mimeType: String
        let byteCount: Int
    }

    init(event: Event) {
        self.id = event.id.uuidString
        self.type = event.type.rawValue
        self.createdAt = Formatters.iso(event.createdAt)
        self.text = event.text
        let meta = event.metadata
        self.metadata = meta.isEmpty ? nil : meta
        if let filename = event.blobFilename {
            self.blob = BlobDescriptor(field: "blob",
                                       filename: filename,
                                       mimeType: event.blobMIMEType ?? "application/octet-stream",
                                       byteCount: event.blobByteCount ?? 0)
        } else {
            self.blob = nil
        }
    }
}
