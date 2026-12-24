import Foundation
import Observation

/// A trip started (and possibly ended) on this device.
struct TripRecord: Codable, Equatable, Identifiable {
    let id: UUID
    var name: String
    let startedAt: Date
    var endedAt: Date?
    /// Set while the trip is paused. Optional, as are `resumeTracking` and
    /// `endedPauses`, so trips stored by older versions still decode.
    var pausedAt: Date?
    /// Location tracking was on when the trip was paused, so resuming restarts it.
    var resumeTracking: Bool?
    /// The pauses that have ended, oldest first. A trip stored by a version
    /// without this list knows only the pause in progress, and its pause and
    /// resume markers on the phone record the rest (`wasPaused(at:marked:)`)
    /// until they leave the phone, when the ended pauses they mark join this
    /// list (`TripManager.keepMarkedPauses`).
    var endedPauses: [DateInterval]?
    /// The "Publish while live" switch as it stood when the trip started.
    /// Optional so trips stored by older versions still decode; they published live.
    let publishWhileLive: Bool?
    /// When the owner released the hold from the website, as the server
    /// reported it (`TripStateService`). Optional so trips stored by older
    /// versions still decode.
    var holdReleasedAt: Date?

    /// The trip started with Publish while live off and has neither ended nor
    /// been released, so the server holds its page (PRD §9.3).
    var isHeld: Bool { publishWhileLive == false && endedAt == nil && holdReleasedAt == nil }

    /// True when the trip was paused at `date`: within an ended pause, ends
    /// included, or at or after the start of the pause in progress.
    func wasPaused(at date: Date) -> Bool {
        if let pausedAt, date >= pausedAt { return true }
        return endedPauses?.contains { $0.contains(date) } ?? false
    }

    /// True when the trip was paused at `date` by its own record or by one of
    /// `marked`, the pauses its markers on the phone record. A marked pause
    /// that starts where a recorded one starts is that pause, and the record
    /// says when it ended, also after the clock has stepped back.
    func wasPaused(at date: Date, marked: [DateInterval]) -> Bool {
        if wasPaused(at: date) { return true }
        let recorded = recordedPauseStarts
        return marked.contains { !recorded.contains($0.start) && $0.contains(date) }
    }

    /// The starts of the pauses the record holds, the one in progress included.
    private var recordedPauseStarts: Set<Date> {
        Set((endedPauses ?? []).map(\.start) + [pausedAt].compactMap { $0 })
    }

    /// Adds to `endedPauses` the ended pauses of `marked` that the record
    /// does not hold, by the rule `wasPaused(at:marked:)` follows. A marked
    /// pause without a resume is left out whatever its start. In a trip under
    /// way it is the pause in progress, which `pausedAt` holds also when an
    /// older build stamped its marker a moment after it. A trip that an older
    /// build ended while paused forgets that last pause, which only the
    /// workout import reads: such a trip ended before the import's start
    /// (`WorkoutImporter.since`), so no workout or route point joins it.
    fileprivate mutating func keep(markedPauses marked: [DateInterval]) {
        let recorded = recordedPauseStarts
        let missing = marked.filter { $0.end != .distantFuture && !recorded.contains($0.start) }
        guard !missing.isEmpty else { return }
        endedPauses = ((endedPauses ?? []) + missing).sorted { $0.start < $1.start }
    }

    /// The pauses that a trip's `trip_pause` and `trip_resume` markers
    /// record, oldest first: each pause marker opens a pause that the next
    /// resume marker closes. A pause without a later resume runs on.
    static func pauses(markedBy markers: [(type: EventType, at: Date)]) -> [DateInterval] {
        var pauses: [DateInterval] = []
        var openedAt: Date?
        for marker in markers.sorted(by: { $0.at < $1.at }) {
            switch marker.type {
            case .tripPause:
                openedAt = openedAt ?? marker.at
            case .tripResume:
                guard let start = openedAt else { continue }
                pauses.append(DateInterval(start: start, end: marker.at))
                openedAt = nil
            default:
                continue
            }
        }
        if let openedAt { pauses.append(DateInterval(start: openedAt, end: .distantFuture)) }
        return pauses
    }

    /// Moves the pause in progress, if any, into `endedPauses`. It ends at
    /// `date`, or at its own start when the clock has stepped back since.
    fileprivate mutating func closePause(at date: Date) {
        guard let pausedAt else { return }
        endedPauses = (endedPauses ?? []) + [DateInterval(start: pausedAt, end: max(date, pausedAt))]
        self.pausedAt = nil
    }
}

/// Owns the active trip plus a local registry of past trips (used to title
/// Outbox sections after a trip ends). Persisted as JSON in `UserDefaults`,
/// the same lightweight style as `AppSettings`.
@MainActor
@Observable
final class TripManager {
    private(set) var activeTrip: TripRecord?
    private(set) var pastTrips: [TripRecord]
    /// Trips deleted for good: the server reported them deleted
    /// (`TripStateService`) or accepted their deletion from this phone. Some
    /// of them only this phone's events name.
    private(set) var confirmedDeletions: Set<UUID>
    /// Trips whose deletion is queued on this phone and has no final answer.
    /// `EventStore` sets them from the `trip_delete` events it holds.
    var waitingDeletions: Set<UUID> = []
    /// Set by the Inbox: runs each time a trip joins `confirmedDeletions`.
    @ObservationIgnored var onDeleted: (() -> Void)?

    @ObservationIgnored private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        self.activeTrip = Self.decode(TripRecord.self, from: defaults, key: Key.active)
        self.pastTrips = Self.decode([TripRecord].self, from: defaults, key: Key.past) ?? []
        self.confirmedDeletions = Self.decode(Set<UUID>.self, from: defaults, key: Key.deleted) ?? []
    }

    var hasActiveTrip: Bool { activeTrip != nil }
    var isPaused: Bool { activeTrip?.pausedAt != nil }

    /// Start a new trip. Any still-active trip is ended first (defensive).
    /// The trip keeps `publishWhileLive`, the Settings switch at its start.
    /// Every caller states it, since a trip that the owner wants held must
    /// not go out as one that publishes.
    @discardableResult
    func startTrip(named name: String, publishWhileLive: Bool, at date: Date = Date()) -> TripRecord {
        if activeTrip != nil { endTrip(at: date) }
        let trip = TripRecord(id: UUID(), name: name, startedAt: date, publishWhileLive: publishWhileLive)
        activeTrip = trip
        persist()
        return trip
    }

    /// End the active trip and move it into the registry. No-op when idle.
    @discardableResult
    func endTrip(at date: Date = Date()) -> TripRecord? {
        guard var trip = activeTrip else { return nil }
        trip.endedAt = date
        trip.closePause(at: date)
        trip.resumeTracking = nil
        pastTrips.append(trip)
        activeTrip = nil
        persist()
        return trip
    }

    // MARK: Pause and resume

    /// Pause the active trip. False when there is none or it is already paused.
    @discardableResult
    func pauseTrip(trackingWasOn: Bool, at date: Date = Date()) -> Bool {
        guard activeTrip != nil, !isPaused else { return false }
        activeTrip?.pausedAt = date
        activeTrip?.resumeTracking = trackingWasOn
        persist()
        return true
    }

    enum ResumeOutcome: Equatable {
        case notPaused
        case resumed(restartTracking: Bool)
    }

    @discardableResult
    func resumeTrip(at date: Date = Date()) -> ResumeOutcome {
        guard isPaused else { return .notPaused }
        let restartTracking = activeTrip?.resumeTracking ?? false
        activeTrip?.closePause(at: date)
        activeTrip?.resumeTracking = nil
        persist()
        return .resumed(restartTracking: restartTracking)
    }

    /// Adds to a trip's record the pauses that `marked`, the pauses its
    /// markers on the phone record, hold and the record lacks. `EventStore`
    /// calls it before such markers leave the phone, so the pauses outlive them.
    func keepMarkedPauses(_ marked: [DateInterval], ofTrip tripId: UUID) {
        if activeTrip?.id == tripId { activeTrip?.keep(markedPauses: marked) }
        for index in pastTrips.indices where pastTrips[index].id == tripId {
            pastTrips[index].keep(markedPauses: marked)
        }
        persist()
    }

    // MARK: State on the server

    /// Records that the owner released the active trip's hold from the
    /// website. The first release is kept.
    func releaseHold(of tripId: UUID, at date: Date) {
        guard activeTrip?.id == tripId, activeTrip?.holdReleasedAt == nil else { return }
        activeTrip?.holdReleasedAt = date
        persist()
    }

    /// The trips marked deleted here, whether the server has the deletion or
    /// it still waits on this phone.
    var deletedTripIDs: Set<UUID> { confirmedDeletions.union(waitingDeletions) }

    /// Whether the trip is marked deleted. Its events stay on this phone and
    /// are not sent.
    func isDeleted(_ tripId: UUID?) -> Bool {
        guard let tripId else { return false }
        return confirmedDeletions.contains(tripId) || waitingDeletions.contains(tripId)
    }

    /// Records that the server has deleted the trip. The active trip ends
    /// here, without the `trip_end` that an end on this phone sends, and is
    /// returned; any other trip is only marked.
    @discardableResult
    func markDeleted(_ tripId: UUID, at date: Date = Date()) -> TripRecord? {
        confirmedDeletions.insert(tripId)
        defer { onDeleted?() }
        guard activeTrip?.id == tripId else {
            persist()
            return nil
        }
        return endTrip(at: date)
    }

    // MARK: Lookup and renaming

    /// Rename an active or past trip. Blank names are ignored.
    func renameTrip(_ tripId: UUID, to name: String) {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if activeTrip?.id == tripId { activeTrip?.name = trimmed }
        for index in pastTrips.indices where pastTrips[index].id == tripId {
            pastTrips[index].name = trimmed
        }
        persist()
    }

    /// The trip a moment belongs to: the active trip from its start onwards,
    /// else the latest past trip whose start and end enclose it. A deleted
    /// trip counts, so a library item from its dates stays on the phone with
    /// that trip.
    func trip(on date: Date) -> TripRecord? {
        if let activeTrip, date >= activeTrip.startedAt { return activeTrip }
        return pastTrips
            .filter { trip in
                guard let endedAt = trip.endedAt else { return false }
                return trip.startedAt <= date && date <= endedAt
            }
            .max { $0.startedAt < $1.startedAt }
    }

    /// Display name for a trip id — active trip, past trip, or nil if unknown.
    func name(for tripId: UUID) -> String? {
        trip(withId: tripId)?.name
    }

    /// The active or past trip with this id, or nil when this phone does not know it.
    func trip(withId tripId: UUID) -> TripRecord? {
        if activeTrip?.id == tripId { return activeTrip }
        return pastTrips.last { $0.id == tripId }
    }

    /// Default trip name, "<Locality> · <Mon YYYY>" — locality-less fallback "Trip · <Mon YYYY>".
    static func defaultName(locality: String?, date: Date = Date()) -> String {
        let formatter = DateFormatter()
        formatter.setLocalizedDateFormatFromTemplate("MMM y")
        let month = formatter.string(from: date)
        let place = locality?.trimmingCharacters(in: .whitespacesAndNewlines)
        return "\((place?.isEmpty == false ? place! : "Trip")) · \(month)"
    }

    // MARK: Persistence

    private func persist() {
        Self.encode(activeTrip, to: defaults, key: Key.active)
        Self.encode(pastTrips, to: defaults, key: Key.past)
        Self.encode(confirmedDeletions.isEmpty ? nil : confirmedDeletions, to: defaults, key: Key.deleted)
    }

    private static func decode<T: Decodable>(_ type: T.Type, from defaults: UserDefaults, key: String) -> T? {
        guard let data = defaults.data(forKey: key) else { return nil }
        return try? JSONDecoder().decode(type, from: data)
    }

    private static func encode<T: Encodable>(_ value: T?, to defaults: UserDefaults, key: String) {
        guard let value, let data = try? JSONEncoder().encode(value) else {
            defaults.removeObject(forKey: key)
            return
        }
        defaults.set(data, forKey: key)
    }

    private enum Key {
        static let active = "trips.active"
        static let past = "trips.past"
        static let deleted = "trips.deleted"
    }
}
