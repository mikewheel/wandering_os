import Foundation
import SwiftData

/// Central place to create and manage events, wrapping the SwiftData context and
/// the on-disk blob store. Views observe events with `@Query`; capture flows use
/// `create(...)` here so blob writing, device-context stamping and trip stamping
/// (`tripId` + `tzOffsetMin`, PRD §4.1) stay in one place.
@MainActor
@Observable
final class EventStore {
    let context: ModelContext
    @ObservationIgnored private let settings: AppSettings
    @ObservationIgnored private let trips: TripManager

    init(context: ModelContext, settings: AppSettings, trips: TripManager) {
        self.context = context
        self.settings = settings
        self.trips = trips
    }

    /// Create an event from in-memory bytes (or no blob at all).
    @discardableResult
    func create(type: EventType,
                createdAt: Date = Date(),
                text: String? = nil,
                metadata: [String: JSONValue]? = nil,
                streamSessionId: UUID? = nil,
                blob: (data: Data, mimeType: String, fileExtension: String)? = nil) -> Event {
        var blobFilename: String?
        var blobMIME: String?
        var blobBytes: Int?
        if let blob, let written = try? BlobStore.shared.write(blob.data, fileExtension: blob.fileExtension) {
            blobFilename = written.filename
            blobBytes = written.byteCount
            blobMIME = blob.mimeType
        }
        return insert(type: type, createdAt: createdAt, text: text, metadata: metadata,
                      streamSessionId: streamSessionId,
                      blobFilename: blobFilename, blobMIME: blobMIME, blobBytes: blobBytes)
    }

    /// Create an event that adopts an already-recorded file (audio/video).
    @discardableResult
    func create(type: EventType,
                fileURL: URL,
                mimeType: String,
                createdAt: Date = Date(),
                text: String? = nil,
                metadata: [String: JSONValue]? = nil) -> Event {
        var blobFilename: String?
        var blobBytes: Int?
        if let adopted = try? BlobStore.shared.adopt(fileAt: fileURL) {
            blobFilename = adopted.filename
            blobBytes = adopted.byteCount
        }
        return insert(type: type, createdAt: createdAt, text: text, metadata: metadata,
                      streamSessionId: nil,
                      blobFilename: blobFilename, blobMIME: mimeType, blobBytes: blobBytes)
    }

    private func insert(type: EventType, createdAt: Date, text: String?,
                        metadata: [String: JSONValue]?, streamSessionId: UUID?,
                        blobFilename: String?, blobMIME: String?, blobBytes: Int?) -> Event {
        var meta = metadata ?? [:]
        if settings.attachDeviceContext { meta["device"] = .object(DeviceContext.snapshot()) }
        let event = Event(type: type, createdAt: createdAt, text: text,
                          metadata: meta.isEmpty ? nil : meta,
                          tripId: trips.activeTrip?.id,
                          streamSessionId: streamSessionId,
                          tzOffsetMin: EnvelopeBuilder.tzOffsetMinutes(at: createdAt),
                          blobFilename: blobFilename, blobMIMEType: blobMIME, blobByteCount: blobBytes)
        context.insert(event)
        save()
        return event
    }

    func save() {
        do { try context.save() }
        catch { print("[EventStore] save failed: \(error)") }
    }

    /// Events stuck in `sending` from a previous process (e.g. killed mid-upload)
    /// go back to `failed` so they retry. Safe: `eventId` is the dedupe key.
    func resetInterruptedSends() {
        let stuck = events(matching: [.sending])
        guard !stuck.isEmpty else { return }
        for event in stuck {
            event.status = .failed
            event.lastError = "Interrupted — will retry"
        }
        save()
    }

    /// Fetch a single event by id (bot_reply `replyTo` lookups, PRD §4.5).
    func event(withId id: UUID) -> Event? {
        var descriptor = FetchDescriptor<Event>(predicate: #Predicate { $0.id == id })
        descriptor.fetchLimit = 1
        return (try? context.fetch(descriptor))?.first
    }

    func events(matching statuses: [EventStatus]) -> [Event] {
        let wanted = Set(statuses.map(\.rawValue))
        let descriptor = FetchDescriptor<Event>(sortBy: [SortDescriptor(\.createdAt)])
        let all = (try? context.fetch(descriptor)) ?? []
        return all.filter { wanted.contains($0.statusRaw) }
    }

    func delete(_ event: Event) {
        if let filename = event.blobFilename { BlobStore.shared.delete(filename) }
        context.delete(event)
        save()
    }
}
