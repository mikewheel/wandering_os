import Foundation
import SwiftData

/// Central place to create and manage events, wrapping the SwiftData context and
/// the on-disk blob store. Views observe events with `@Query`; capture flows use
/// `create(...)` here so blob writing, device-context stamping and trip stamping
/// (`tripId` + `tzOffsetMin`, PRD §4.1) stay in one place.
@MainActor
@Observable
final class EventStore {
    /// The trip recorded on a new event.
    enum TripStamp {
        case active
        /// A given trip, or none.
        case fixed(UUID?)
    }

    let context: ModelContext
    @ObservationIgnored private let settings: AppSettings
    @ObservationIgnored private let trips: TripManager
    @ObservationIgnored private let defaults: UserDefaults
    /// Above zero while `savingOnce` runs, which saves at its end.
    @ObservationIgnored private var heldSaves = 0
    /// Called with the id of each event removed from the phone, before its
    /// file goes. The app stops the event's upload here.
    @ObservationIgnored var onRemove: ((UUID) -> Void)?

    init(context: ModelContext, settings: AppSettings, trips: TripManager, defaults: UserDefaults = .standard) {
        self.context = context
        self.settings = settings
        self.trips = trips
        self.defaults = defaults
    }

    /// Create an event from in-memory bytes (or no blob at all).
    ///
    /// An `id` names the event for a source that derives ids from its own
    /// records, such as Apple Watch workouts. When an event with that id is
    /// stored, it is returned unchanged: inserting it again would make
    /// SwiftData overwrite the stored one, and a sent event would go back to
    /// pending.
    ///
    /// `capturedHere` is false for an event another device recorded, which
    /// then carries no device context.
    @discardableResult
    func create(id: UUID? = nil,
                type: EventType,
                createdAt: Date = Date(),
                text: String? = nil,
                metadata: [String: JSONValue]? = nil,
                streamSessionId: UUID? = nil,
                tzOffsetMin: Int? = nil,
                trip: TripStamp = .active,
                capturedHere: Bool = true,
                blob: (data: Data, mimeType: String, fileExtension: String)? = nil) -> Event {
        if let id, let stored = event(withId: id) { return stored }
        var blobFilename: String?
        var blobMIME: String?
        var blobBytes: Int?
        if let blob, let written = try? BlobStore.shared.write(blob.data, fileExtension: blob.fileExtension) {
            blobFilename = written.filename
            blobBytes = written.byteCount
            blobMIME = blob.mimeType
        }
        let event = insert(id: id ?? UUID(), type: type, createdAt: createdAt, text: text, metadata: metadata,
                           streamSessionId: streamSessionId, tzOffsetMin: tzOffsetMin, trip: trip,
                           capturedHere: capturedHere,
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
                trip: TripStamp = .active) -> Event {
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

    private func insert(id: UUID = UUID(), type: EventType, createdAt: Date, text: String?,
                        metadata: [String: JSONValue]?, streamSessionId: UUID? = nil,
                        tzOffsetMin: Int? = nil, trip: TripStamp = .active, capturedHere: Bool = true,
                        blobFilename: String? = nil, blobMIME: String? = nil, blobBytes: Int? = nil) -> Event {
        var meta = metadata ?? [:]
        // The phone's state describes a capture made on it now. An edit or
        // deletion is not a capture, and another device's record was captured there.
        if settings.attachDeviceContext, capturedHere, !type.isRevision {
            meta["device"] = .object(DeviceContext.snapshot())
        }
        let tripId: UUID? = switch trip {
        case .active: trips.activeTrip?.id
        case .fixed(let id): id
        }
        let event = Event(id: id, type: type, createdAt: createdAt, text: text,
                          metadata: meta.isEmpty ? nil : meta,
                          tripId: tripId,
                          streamSessionId: streamSessionId,
                          tzOffsetMin: tzOffsetMin ?? EnvelopeBuilder.tzOffsetMinutes(at: createdAt),
                          blobFilename: blobFilename, blobMIMEType: blobMIME, blobByteCount: blobBytes)
        context.insert(event)
        return event
    }

    func save() {
        guard heldSaves == 0 else { return }
        do { try context.save() }
        catch { print("[EventStore] save failed: \(error)") }
    }

    /// Runs `body` and saves once at its end, so that many events created in
    /// a row, such as the fixes of a workout's route, cost one write. Events
    /// created in `body` are found by id before that save.
    func savingOnce<T>(_ body: () -> T) -> T {
        heldSaves += 1
        defer {
            heldSaves -= 1
            save()
        }
        return body()
    }

    /// Events stuck in `sending` from a previous process (e.g. killed mid-upload)
    /// go back to `failed` so they retry. Safe: `eventId` is the dedupe key. An
    /// event whose file is still uploading through a link turns `sending` again
    /// at the upload's next progress report or the next attempt.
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

    /// Events in any of these states, oldest first.
    func events(matching statuses: [EventStatus]) -> [Event] {
        let wanted = statuses.map(\.rawValue)
        let descriptor = FetchDescriptor<Event>(predicate: #Predicate { wanted.contains($0.statusRaw) },
                                                sortBy: [SortDescriptor(\.createdAt)])
        return (try? context.fetch(descriptor)) ?? []
    }

    /// When the fixes this phone took from `start` to `end` were made, oldest
    /// first. Fixes another device recorded carry `source` in their metadata
    /// and are left out.
    func phoneFixTimes(from start: Date, to end: Date) -> [Date] {
        let fix = EventType.locationStream.rawValue
        let descriptor = FetchDescriptor<Event>(predicate: #Predicate {
            $0.typeRaw == fix && $0.createdAt >= start && $0.createdAt <= end
        }, sortBy: [SortDescriptor(\.createdAt)])
        return ((try? context.fetch(descriptor)) ?? [])
            .filter(Self.isPhoneFix)
            .map(\.createdAt)
    }

    /// The stretches of the phone's track from `start` to `end` whose fixes
    /// have left the phone: deleted everywhere, deleted before they were
    /// sent, or removed from the phone only. Each runs from the first to the
    /// last of fixes removed together with no gap over `removedTrackGap`.
    /// Kept in `UserDefaults` for good, so that a workout route read later
    /// stays off them as it does off the fixes still stored.
    func removedPhoneTrack(from start: Date, to end: Date) -> [DateInterval] {
        Self.removedPhoneTrack(in: defaults).filter { $0.end >= start && $0.start <= end }
    }

    /// The longest gap between two removed fixes of one stretch: twice the
    /// route's overlap window, so a time within that window of a stretch is
    /// within it of one of the stretch's fixes.
    static let removedTrackGap = 2 * WorkoutRoutePlan.overlapWindow

    /// A `location_stream` fix this phone took. Fixes another device
    /// recorded carry `source` in their metadata.
    private static func isPhoneFix(_ event: Event) -> Bool {
        event.type == .locationStream && event.metadata["source"] == nil
    }

    /// Records the stretches of the phone's track that `events` hold. Runs
    /// before they are removed, while their properties can still be read.
    private func keepPhoneTrack(of events: [Event]) {
        var stretches: [DateInterval] = []
        for time in events.filter(Self.isPhoneFix).map(\.createdAt).sorted() {
            if let last = stretches.last, time.timeIntervalSince(last.end) <= Self.removedTrackGap {
                stretches[stretches.count - 1].end = time
            } else {
                stretches.append(DateInterval(start: time, duration: 0))
            }
        }
        guard !stretches.isEmpty else { return }
        let kept = (Self.removedPhoneTrack(in: defaults) + stretches).sorted { $0.start < $1.start }
        guard let data = try? JSONEncoder().encode(kept) else { return }
        defaults.set(data, forKey: Self.removedPhoneTrackKey)
    }

    private static func removedPhoneTrack(in defaults: UserDefaults) -> [DateInterval] {
        guard let data = defaults.data(forKey: removedPhoneTrackKey) else { return [] }
        return (try? JSONDecoder().decode([DateInterval].self, from: data)) ?? []
    }

    private static let removedPhoneTrackKey = "events.removedPhoneTrack"

    /// Writes into the trip records the pauses that the trip markers among
    /// `events` take part in, so that the pauses outlive the markers. Runs
    /// before they are removed.
    private func keepPauses(of events: [Event]) {
        let markers = events.filter { $0.type == .tripPause || $0.type == .tripResume }
        for tripId in Set(markers.compactMap(\.tripId)) {
            trips.keepMarkedPauses(markedPauses(ofTrip: tripId), ofTrip: tripId)
        }
    }

    /// The pauses that a trip's `trip_pause` and `trip_resume` markers on
    /// this phone record (`TripRecord.pauses(markedBy:)`).
    func markedPauses(ofTrip tripId: UUID) -> [DateInterval] {
        let trip: UUID? = tripId
        let pause = EventType.tripPause.rawValue
        let resume = EventType.tripResume.rawValue
        let descriptor = FetchDescriptor<Event>(predicate: #Predicate {
            $0.tripId == trip && ($0.typeRaw == pause || $0.typeRaw == resume)
        })
        let markers = ((try? context.fetch(descriptor)) ?? []).map { (type: $0.type, at: $0.createdAt) }
        return TripRecord.pauses(markedBy: markers)
    }

    /// Remove the copy on this phone.
    func delete(_ event: Event) {
        delete([event])
    }

    /// Remove the copies on this phone.
    func delete(_ events: [Event]) {
        keepPhoneTrack(of: events)
        keepPauses(of: events)
        for event in events { remove(event) }
        save()
    }

    private func remove(_ event: Event) {
        onRemove?(event.id)
        if let filename = event.blobFilename { BlobStore.shared.delete(filename) }
        context.delete(event)
    }

    // MARK: Edits and deletions after capture

    /// Change an event's text, and the trip's name when the event is its
    /// `trip_start`. Returns the `event_edit` queued for the server, or nil when
    /// nothing changed or the server cannot have the event yet.
    @discardableResult
    func edit(_ event: Event, text: String) -> Event? {
        let newText = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard event.type.canEditText, newText != event.text ?? "" else { return nil }
        if event.type == .tripStart {
            guard !newText.isEmpty else { return nil }
            if let tripId = event.tripId { trips.renameTrip(tripId, to: newText) }
        }
        let revision = event.mayHaveReachedServer ? queueRevision(.eventEdit, of: event, text: newText) : nil
        event.applyText(newText)
        save()
        return revision
    }

    /// Remove events from this phone and, for those the server may have, queue
    /// the `event_delete` that removes them everywhere else. Trip starts and
    /// ends are left alone. Returns what was queued.
    @discardableResult
    func deleteEverywhere(_ events: [Event]) -> [Event] {
        let deleted = events.filter(\.type.canDelete)
        keepPhoneTrack(of: deleted)
        keepPauses(of: deleted)
        var queued: [Event] = []
        for event in deleted {
            if event.mayHaveReachedServer { queued.append(queueRevision(.eventDelete, of: event, text: nil)) }
            remove(event)
        }
        save()
        return queued
    }

    private func queueRevision(_ type: EventType, of target: Event, text: String?) -> Event {
        let revision = insert(type: type, createdAt: Date(), text: text,
                              metadata: ["targetEventId": .string(target.id.uuidString.lowercased())],
                              trip: .fixed(target.tripId))
        let taken = target.createdAt.formatted(date: .abbreviated, time: .shortened)
        revision.revisionSummary = "\(target.type.label) from \(taken)"
        return revision
    }

    /// Forget edits and deletions the server has accepted. Runs at launch,
    /// before any view can hold one.
    func removeDeliveredRevisions() {
        let sent = EventStatus.sent.rawValue
        let edit = EventType.eventEdit.rawValue
        let delete = EventType.eventDelete.rawValue
        let delivered = FetchDescriptor<Event>(predicate: #Predicate {
            $0.statusRaw == sent && ($0.typeRaw == edit || $0.typeRaw == delete)
        })
        for event in (try? context.fetch(delivered)) ?? [] { remove(event) }
        save()
    }
}
