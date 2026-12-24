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
    @ObservationIgnored private let defaults: UserDefaults
    /// Above zero while `savingOnce` runs, which saves at its end.
    @ObservationIgnored private var heldSaves = 0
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
    /// Called with the ids of events that the owner deletes for good, before
    /// that is saved: everywhere, or from this phone while no upload was tried.
    /// The workout import drops their routes here.
    @ObservationIgnored var onDeletedForGood: (([UUID]) -> Void)?

    init(context: ModelContext, settings: AppSettings, trips: TripManager, defaults: UserDefaults = .standard) {
        self.context = context
        self.settings = settings
        self.trips = trips
        self.defaults = defaults
        refreshWaitingDeletions()
    }

    /// Create an event without a file.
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
                trip: TripStamp,
                capturedHere: Bool = true) -> Event {
        if let id, let stored = event(withId: id) { return stored }
        let event = insert(id: id ?? UUID(), type: type, createdAt: createdAt, text: text, metadata: metadata,
                           streamSessionId: streamSessionId, tzOffsetMin: tzOffsetMin, trip: trip,
                           capturedHere: capturedHere)
        save()
        return event
    }

    /// Create an event with a file of these bytes. Without room for the file it
    /// throws `FileNotStored` and creates nothing.
    @discardableResult
    func create(type: EventType,
                createdAt: Date = Date(),
                text: String? = nil,
                metadata: [String: JSONValue]? = nil,
                tzOffsetMin: Int? = nil,
                trip: TripStamp,
                blob: (data: Data, mimeType: String, fileExtension: String)) throws -> Event {
        let written = try BlobStore.shared.write(blob.data, fileExtension: blob.fileExtension)
        let event = insert(type: type, createdAt: createdAt, text: text, metadata: metadata,
                           tzOffsetMin: tzOffsetMin, trip: trip,
                           blobFilename: written.filename, blobMIME: blob.mimeType, blobBytes: written.byteCount)
        save()
        return event
    }

    /// Create an event with a copy of an already-recorded file (audio/video).
    /// Without room for the copy it throws `FileNotStored` and creates nothing.
    @discardableResult
    func create(type: EventType,
                fileURL: URL,
                mimeType: String,
                createdAt: Date = Date(),
                text: String? = nil,
                metadata: [String: JSONValue]? = nil,
                tzOffsetMin: Int? = nil,
                trip: TripStamp) throws -> Event {
        let adopted = try BlobStore.shared.adopt(fileAt: fileURL)
        let event = insert(type: type, createdAt: createdAt, text: text, metadata: metadata,
                           tzOffsetMin: tzOffsetMin, trip: trip,
                           blobFilename: adopted.filename, blobMIME: mimeType, blobBytes: adopted.byteCount)
        save()
        return event
    }

    /// Adds an event without saving it.
    func insert(id: UUID = UUID(), type: EventType, createdAt: Date, text: String?,
                metadata: [String: JSONValue]?, streamSessionId: UUID? = nil,
                tzOffsetMin: Int? = nil, trip: TripStamp, capturedHere: Bool = true,
                blobFilename: String? = nil, blobMIME: String? = nil, blobBytes: Int? = nil) -> Event {
        var meta = metadata ?? [:]
        // The phone's state describes a capture made on it now. An edit or
        // deletion is not a capture, and another device's record was captured there.
        if settings.attachDeviceContext, capturedHere, !type.isChange {
            meta["device"] = .object(DeviceContext.snapshot())
        }
        let tripId: UUID? = switch trip {
        case .active: trips.activeTrip?.id
        case .capture(let opened): trips.tripForCapture(openedDuring: opened)
        case .fixed(let id): id
        }
        let event = Event(id: id, type: type, createdAt: createdAt, text: text,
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

    /// When the fixes this phone took from `start` to `end` were made, oldest
    /// first. Fixes another device recorded are left out.
    func phoneFixTimes(from start: Date, to end: Date) -> [Date] {
        let fix = EventType.locationStream.rawValue
        let descriptor = FetchDescriptor<Event>(predicate: #Predicate {
            $0.typeRaw == fix && $0.createdAt >= start && $0.createdAt <= end
        }, sortBy: [SortDescriptor(\.createdAt)])
        return ((try? context.fetch(descriptor)) ?? [])
            .filter(\.isPhoneFix)
            .map(\.createdAt)
    }

    /// The stretches of the phone's track from `start` to `end` whose fixes
    /// have left the phone, whatever removed them. Each runs from the first to
    /// the last of fixes removed together with no gap over `removedTrackGap`.
    /// Kept in `UserDefaults` for good, so that a workout route read later
    /// stays off them as it does off the fixes still stored.
    func removedPhoneTrack(from start: Date, to end: Date) -> [DateInterval] {
        Self.removedPhoneTrack(in: defaults).filter { $0.end >= start && $0.start <= end }
    }

    /// The longest gap between two removed fixes of one stretch: twice the
    /// route's overlap window, so a time within that window of a stretch is
    /// within it of one of the stretch's fixes.
    static let removedTrackGap = 2 * WorkoutRoutePlan.overlapWindow

    /// Records the stretches of the phone's track that `events` hold.
    private func keepPhoneTrack(of events: [Event]) {
        var stretches: [DateInterval] = []
        for time in events.filter(\.isPhoneFix).map(\.createdAt).sorted() {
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
    /// `events` take part in, so that the pauses outlive the markers.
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
    func delete(_ event: Event) { delete([event]) }

    /// Remove the copies on this phone. The deletion of a trip stays once the
    /// server may have it, and discarding one before that brings the trip back.
    /// An event whose edit is discarded goes back to what the server has.
    func delete(_ events: [Event]) {
        let removed = events.filter { $0.isStored && $0.canBeRemoved }
        let edited = Set(removed.compactMap(EventEdit.init).map(\.targetID))
        onDeletedForGood?(removed.filter { !$0.mayHaveReachedServer }.map(\.id))
        remove(removed)
        showServerValues(of: edited)
        save()
        refreshWaitingDeletions()
    }

    /// Removes events and their files without saving. Every event leaves the
    /// phone here, after the phone's track and the pauses that these events
    /// record are kept for the workout routes still to be read.
    func remove(_ events: [Event]) {
        keepPhoneTrack(of: events)
        keepPauses(of: events)
        for event in events {
            onRemove?(event.id)
            if let filename = event.blobFilename { BlobStore.shared.delete(filename) }
            context.delete(event)
            removals += 1
        }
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
        let deleted = events.filter { $0.isStored && $0.type.canDelete }
        let queued = deleted.filter(serverMayHave).map { queueRevision(.eventDelete, of: $0, text: nil) }
        onDeletedForGood?(deleted.map(\.id))
        remove(deleted)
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

    /// Edits and deletions of single events that wait to be sent.
    func unsentRevisions() -> [Event] {
        let types = [EventType.eventEdit, .eventDelete].map(\.rawValue)
        let statuses = [EventStatus.pending, .failed].map(\.rawValue)
        return (try? context.fetch(FetchDescriptor<Event>(predicate: #Predicate {
            types.contains($0.typeRaw) && statuses.contains($0.statusRaw)
        }))) ?? []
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
        remove((try? context.fetch(delivered)) ?? [])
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
