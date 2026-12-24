import Foundation
import SwiftData

/// Central place to create and manage events, wrapping the SwiftData context and
/// the on-disk blob store. The Outbox reads the events through `OutboxFeed`;
/// capture flows use `create(...)` here so blob writing, device-context stamping
/// and trip stamping (`tripId` + `tzOffsetMin`, PRD §4.1) stay in one place.
@MainActor
@Observable
final class EventStore {
    /// The trip recorded on a new event. `create` has no default for it: a late
    /// capture saved without its deleted trip would go out.
    enum TripStamp {
        /// The trip under way, for tracked fixes and trip markers.
        case active
        /// The trip of a capture whose screen opened during the given trip
        /// (`TripManager.tripForCapture`).
        case capture(openedDuring: UUID?)
        /// A given trip, or none.
        case fixed(UUID?)
    }

    /// "Last error" of an event that was being sent when the app ended.
    static let interruptedMessage = "Interrupted — will retry"

    let context: ModelContext
    @ObservationIgnored private let settings: AppSettings
    @ObservationIgnored let trips: TripManager
    /// How many edits of each event the server has accepted since launch. An
    /// answer about the event that was asked for before one of them can be from
    /// before that edit.
    var acceptedEdits: [UUID: Int] = [:]
    /// How many requests without an answer carry each event or an edit of it.
    /// The server can take a change that the owner discards on its way, so the
    /// event keeps its `serverValues` until the last answer.
    @ObservationIgnored var requestsInFlight: [UUID: Int] = [:]
    /// How many events were removed from the phone since launch.
    @ObservationIgnored private(set) var removals = 0
    /// Called with the id of each event removed from the phone, before its
    /// file goes. The app stops the event's upload here.
    @ObservationIgnored var onRemove: ((UUID) -> Void)?
    /// Called with the id of an event once the app learns that the owner
    /// deleted it on the website. The Inbox drops the replies to it here.
    @ObservationIgnored var onDeletedOnWebsite: ((UUID) -> Void)?

    init(context: ModelContext, settings: AppSettings, trips: TripManager) {
        self.context = context
        self.settings = settings
        self.trips = trips
        refreshWaitingDeletions()
    }

    /// Create an event from in-memory bytes (or no blob at all).
    @discardableResult
    func create(type: EventType,
                createdAt: Date = Date(),
                text: String? = nil,
                metadata: [String: JSONValue]? = nil,
                streamSessionId: UUID? = nil,
                tzOffsetMin: Int? = nil,
                trip: TripStamp,
                blob: (data: Data, mimeType: String, fileExtension: String)? = nil) -> Event {
        var blobFilename: String?
        var blobMIME: String?
        var blobBytes: Int?
        if let blob, let written = try? BlobStore.shared.write(blob.data, fileExtension: blob.fileExtension) {
            blobFilename = written.filename
            blobBytes = written.byteCount
            blobMIME = blob.mimeType
        }
        let event = insert(type: type, createdAt: createdAt, text: text, metadata: metadata,
                           streamSessionId: streamSessionId, tzOffsetMin: tzOffsetMin, trip: trip,
                           blobFilename: blobFilename, blobMIME: blobMIME, blobBytes: blobBytes)
        save()
        return event
    }

    /// Create an event that adopts an already-recorded file (audio/video).
    @discardableResult
    func create(type: EventType,
                fileURL: URL,
                mimeType: String,
                createdAt: Date = Date(),
                text: String? = nil,
                metadata: [String: JSONValue]? = nil,
                tzOffsetMin: Int? = nil,
                trip: TripStamp) -> Event {
        var blobFilename: String?
        var blobBytes: Int?
        if let adopted = try? BlobStore.shared.adopt(fileAt: fileURL) {
            blobFilename = adopted.filename
            blobBytes = adopted.byteCount
        }
        let event = insert(type: type, createdAt: createdAt, text: text, metadata: metadata,
                           streamSessionId: nil, tzOffsetMin: tzOffsetMin, trip: trip,
                           blobFilename: blobFilename, blobMIME: mimeType, blobBytes: blobBytes)
        save()
        return event
    }

    /// Adds an event without saving it.
    func insert(type: EventType, createdAt: Date, text: String?,
                metadata: [String: JSONValue]?, streamSessionId: UUID? = nil,
                tzOffsetMin: Int? = nil, trip: TripStamp,
                blobFilename: String? = nil, blobMIME: String? = nil, blobBytes: Int? = nil) -> Event {
        var meta = metadata ?? [:]
        // An edit or deletion is not a capture, so the phone's state says nothing about it.
        if settings.attachDeviceContext, !type.isChange { meta["device"] = .object(DeviceContext.snapshot()) }
        let tripId: UUID? = switch trip {
        case .active: trips.activeTrip?.id
        case .capture(let opened): trips.tripForCapture(openedDuring: opened)
        case .fixed(let id): id
        }
        let event = Event(type: type, createdAt: createdAt, text: text,
                          metadata: meta.isEmpty ? nil : meta,
                          tripId: tripId,
                          streamSessionId: streamSessionId,
                          tzOffsetMin: tzOffsetMin ?? EnvelopeBuilder.tzOffsetMinutes(at: createdAt),
                          blobFilename: blobFilename, blobMIMEType: blobMIME, blobByteCount: blobBytes)
        event.savedAfterTripDeletion = !type.isChange && trips.isDeleted(tripId)
        context.insert(event)
        return event
    }

    func save() {
        do { try context.save() }
        catch { print("[EventStore] save failed: \(error)") }
    }

    /// Events stuck in `sending` from a previous process (e.g. killed mid-upload)
    /// go back to `failed` so they retry. Safe: `eventId` is the dedupe key. An
    /// event whose file is still uploading through a link turns `sending` again
    /// at the upload's next progress report or the next attempt. A refused edit
    /// that was being sent again waits from then on, so its event shows it.
    func resetInterruptedSends() {
        let stuck = events(matching: [.sending])
        guard !stuck.isEmpty else { return }
        for event in stuck {
            event.status = .failed
            event.lastError = Self.interruptedMessage
        }
        showWaitingEdits()
        save()
    }

    /// Fetch a single event by id (bot_reply `replyTo` lookups, PRD §4.5).
    func event(withId id: UUID) -> Event? {
        var descriptor = FetchDescriptor<Event>(predicate: #Predicate { $0.id == id })
        descriptor.fetchLimit = 1
        return (try? context.fetch(descriptor))?.first
    }

    /// Every event on the phone.
    func newestFirst() -> [Event] {
        let descriptor = FetchDescriptor<Event>(sortBy: [SortDescriptor(\.createdAt, order: .reverse)])
        return (try? context.fetch(descriptor)) ?? []
    }

    /// Events in any of these states, oldest first.
    func events(matching statuses: [EventStatus]) -> [Event] {
        let wanted = statuses.map(\.rawValue)
        let descriptor = FetchDescriptor<Event>(predicate: #Predicate { wanted.contains($0.statusRaw) },
                                                sortBy: [SortDescriptor(\.createdAt)])
        return (try? context.fetch(descriptor)) ?? []
    }

    /// Remove the copy on this phone.
    func delete(_ event: Event) { delete([event]) }

    /// Remove the copies on this phone. The deletion of a trip stays once the
    /// server may have it, and discarding one before that brings the trip back.
    /// An event whose edit is discarded goes back to what the server has.
    func delete(_ events: [Event]) {
        let removed = events.filter { $0.isStored && $0.canBeRemoved }
        let edited = Set(removed.compactMap(EventEdit.init).map(\.targetID))
        for event in removed { remove(event) }
        showServerValues(of: edited)
        save()
        refreshWaitingDeletions()
    }

    /// Removes the event and its file without saving.
    func remove(_ event: Event) {
        onRemove?(event.id)
        if let filename = event.blobFilename { BlobStore.shared.delete(filename) }
        context.delete(event)
        removals += 1
    }

    // MARK: Edits and deletions after capture

    /// Whether a change to the event goes to the server as well: the server
    /// may have the event, and neither the event nor its trip was deleted
    /// there. A change made while the trip's deletion waits is queued and stays
    /// here with the trip, so that it can go out if the trip comes back.
    func serverMayHave(_ event: Event) -> Bool {
        event.mayHaveReachedServer && !event.deletedOnWebsite
            && !(event.tripId.map(trips.confirmedDeletions.contains) ?? false)
    }

    /// Change an event's text, and the trip's name when the event is its
    /// `trip_start`. Returns the `event_edit` queued for the server, or nil when
    /// nothing changed, the server cannot have the event yet or its trip was
    /// deleted.
    @discardableResult
    func edit(_ event: Event, text: String) -> Event? {
        // The place stays as it is, so no privacy zone applies.
        revise(event, .between(event, text: text, createdAt: event.createdAt, place: event.place),
               zones: ZoneFilter(zones: []))
    }

    /// Change an event's text, time or place, and the trip's name when the
    /// event is its `trip_start`. An event the server may have gets one
    /// `event_edit` with the changed fields; one never sent changes on the
    /// phone only and goes out with its new values, and one of a trip the
    /// server deleted changes on the phone only. Returns the queued edit, or
    /// nil when nothing was queued. Empty changes, a field the type does not
    /// allow, an empty trip name, a time outside the trip and a place where
    /// `zones` would drop a capture's coordinates change nothing
    /// (`EventChanges.isAllowed`).
    @discardableResult
    func revise(_ event: Event, _ changes: EventChanges, zones: ZoneFilter) -> Event? {
        let trip = event.tripId.flatMap(trips.trip(withId:))
        let timeRange = EventTimeEdit.allowedRange(trip: trip, now: Date())
        guard !changes.isEmpty, changes.isAllowed(for: event, timeRange: timeRange, zones: zones) else { return nil }
        if event.type == .tripStart, let name = changes.text, let tripId = event.tripId {
            trips.renameTrip(tripId, to: name)
        }
        let revision = serverMayHave(event)
            ? queueRevision(.eventEdit, of: event, text: changes.text, changing: changes.revisionMetadata)
            : nil
        event.serverValues = revision == nil ? nil : event.serverValues ?? ServerValues(event)
        if let text = changes.text { event.applyText(text) }
        if let createdAt = changes.createdAt { event.createdAt = createdAt }
        if let place = changes.place { event.applyPlace(place) }
        save()
        return revision
    }

    /// Remove events from this phone and, for those the server may have, queue
    /// the `event_delete` that removes them everywhere else. Trip starts and
    /// ends are left alone. Returns what was queued.
    @discardableResult
    func deleteEverywhere(_ events: [Event]) -> [Event] {
        var queued: [Event] = []
        for event in events where event.isStored && event.type.canDelete {
            if serverMayHave(event) { queued.append(queueRevision(.eventDelete, of: event, text: nil)) }
            remove(event)
        }
        save()
        return queued
    }

    /// `changing` holds the `meta` entries of an edit besides `targetEventId`.
    private func queueRevision(_ type: EventType, of target: Event, text: String?,
                               changing fields: [String: JSONValue] = [:]) -> Event {
        let revision = insert(type: type, createdAt: Date(), text: text,
                              metadata: fields.merging(["targetEventId": .string(target.wireID)]) { _, id in id },
                              trip: .fixed(target.tripId))
        let taken = target.createdAt.formatted(date: .abbreviated, time: .shortened)
        revision.revisionSummary = "\(target.type.label) from \(taken)"
        return revision
    }

    /// Forget edits and deletions the server has accepted, deletions of trips
    /// included. Runs at launch, before any view can hold one.
    func removeDeliveredRevisions() {
        let sent = EventStatus.sent.rawValue
        let edit = EventType.eventEdit.rawValue
        let delete = EventType.eventDelete.rawValue
        let tripDelete = EventType.tripDelete.rawValue
        let delivered = FetchDescriptor<Event>(predicate: #Predicate {
            $0.statusRaw == sent && ($0.typeRaw == edit || $0.typeRaw == delete || $0.typeRaw == tripDelete)
        })
        for event in (try? context.fetch(delivered)) ?? [] { remove(event) }
        save()
    }

    /// The event of the same trip, or among untripped events, that is
    /// nearest in time to `event` and has coordinates of its own. The place
    /// picker starts there for an event without a place. Looks at up to 200
    /// events on each side.
    func nearestLocatedEvent(to event: Event) -> Event? {
        let tripId = event.tripId
        let id = event.id
        let at = event.createdAt
        var before = FetchDescriptor<Event>(
            predicate: #Predicate { $0.tripId == tripId && $0.id != id && $0.createdAt <= at },
            sortBy: [SortDescriptor(\.createdAt, order: .reverse)])
        var after = FetchDescriptor<Event>(
            predicate: #Predicate { $0.tripId == tripId && $0.id != id && $0.createdAt > at },
            sortBy: [SortDescriptor(\.createdAt)])
        before.fetchLimit = 200
        after.fetchLimit = 200
        let candidates = [before, after].compactMap { descriptor in
            ((try? context.fetch(descriptor)) ?? []).first { $0.coordinate != nil }
        }
        return candidates.min { abs($0.createdAt.timeIntervalSince(at)) < abs($1.createdAt.timeIntervalSince(at)) }
    }
}
