import Foundation
import Observation

/// A trip started (and possibly ended) on this device.
struct TripRecord: Codable, Equatable, Identifiable {
    let id: UUID
    var name: String
    let startedAt: Date
    var endedAt: Date?
}

/// Owns the active trip plus a local registry of past trips (used to title
/// Outbox sections after a trip ends). Persisted as JSON in `UserDefaults`,
/// the same lightweight style as `AppSettings`.
@MainActor
@Observable
final class TripManager {
    private(set) var activeTrip: TripRecord?
    private(set) var pastTrips: [TripRecord]

    @ObservationIgnored private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        self.activeTrip = Self.decode(TripRecord.self, from: defaults, key: Key.active)
        self.pastTrips = Self.decode([TripRecord].self, from: defaults, key: Key.past) ?? []
    }

    var hasActiveTrip: Bool { activeTrip != nil }

    /// Start a new trip. Any still-active trip is ended first (defensive).
    @discardableResult
    func startTrip(named name: String, at date: Date = Date()) -> TripRecord {
        if activeTrip != nil { endTrip(at: date) }
        let trip = TripRecord(id: UUID(), name: name, startedAt: date)
        activeTrip = trip
        persist()
        return trip
    }

    /// End the active trip and move it into the registry. No-op when idle.
    @discardableResult
    func endTrip(at date: Date = Date()) -> TripRecord? {
        guard var trip = activeTrip else { return nil }
        trip.endedAt = date
        pastTrips.append(trip)
        activeTrip = nil
        persist()
        return trip
    }

    /// Display name for a trip id — active trip, past trip, or nil if unknown.
    func name(for tripId: UUID) -> String? {
        if activeTrip?.id == tripId { return activeTrip?.name }
        return pastTrips.last(where: { $0.id == tripId })?.name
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
    }
}
