import Foundation
import Observation

/// A trip started (and possibly ended) on this device.
struct TripRecord: Codable, Equatable, Identifiable {
    let id: UUID
    var name: String
    let startedAt: Date
    var endedAt: Date?
    /// Set while the trip is paused. Optional, as is `resumeTracking`, so trips
    /// stored by older versions still decode.
    var pausedAt: Date?
    /// Location tracking was on when the trip was paused, so resuming restarts it.
    var resumeTracking: Bool?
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
}

/// Owns the active trip plus a local registry of past trips (used to title
/// Outbox sections after a trip ends). Persisted as JSON in `UserDefaults`,
/// the same lightweight style as `AppSettings`.
@MainActor
@Observable
final class TripManager {
    private(set) var activeTrip: TripRecord?
    private(set) var pastTrips: [TripRecord]
    /// Trips the server reported deleted (`TripStateService`), including
    /// trips that only this phone's events name.
    private(set) var deletedTripIDs: Set<UUID>

    @ObservationIgnored private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        self.activeTrip = Self.decode(TripRecord.self, from: defaults, key: Key.active)
        self.pastTrips = Self.decode([TripRecord].self, from: defaults, key: Key.past) ?? []
        self.deletedTripIDs = Self.decode(Set<UUID>.self, from: defaults, key: Key.deleted) ?? []
    }

    var hasActiveTrip: Bool { activeTrip != nil }
    var isPaused: Bool { activeTrip?.pausedAt != nil }

    /// Start a new trip. Any still-active trip is ended first (defensive).
    /// The trip keeps `publishWhileLive`, the Settings switch at its start.
    @discardableResult
    func startTrip(named name: String, publishWhileLive: Bool = true, at date: Date = Date()) -> TripRecord {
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
        trip.pausedAt = nil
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
    func resumeTrip() -> ResumeOutcome {
        guard isPaused else { return .notPaused }
        let restartTracking = activeTrip?.resumeTracking ?? false
        activeTrip?.pausedAt = nil
        activeTrip?.resumeTracking = nil
        persist()
        return .resumed(restartTracking: restartTracking)
    }

    // MARK: State on the server

    /// Records that the owner released the active trip's hold from the
    /// website. The first release is kept.
    func releaseHold(of tripId: UUID, at date: Date) {
        guard activeTrip?.id == tripId, activeTrip?.holdReleasedAt == nil else { return }
        activeTrip?.holdReleasedAt = date
        persist()
    }

    /// Whether the server reported the trip deleted. Its events stay on this
    /// phone and are not sent.
    func isDeleted(_ tripId: UUID?) -> Bool {
        tripId.map(deletedTripIDs.contains) ?? false
    }

    /// Records that the trip was deleted on another device. The active trip
    /// ends here, without the `trip_end` that an end on this phone sends, and
    /// is returned; any other trip is only marked.
    @discardableResult
    func markDeleted(_ tripId: UUID, at date: Date = Date()) -> TripRecord? {
        deletedTripIDs.insert(tripId)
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
    /// else the latest past trip whose start and end enclose it. A trip
    /// deleted on another device counts, so a library item from its dates
    /// stays on the phone with the trip's other events.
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
        Self.encode(deletedTripIDs.isEmpty ? nil : deletedTripIDs, to: defaults, key: Key.deleted)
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
