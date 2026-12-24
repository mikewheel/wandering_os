import Foundation

/// Workouts whose route has not been read yet, kept in `UserDefaults`.
///
/// The watch saves a route a little after its workout, so the route is often
/// missing when the workout is first read. Each import looks again for the
/// workouts listed here. A workout listed more than 24 hours before is looked
/// for once more and then given up.
struct WorkoutRouteBacklog: Codable, Equatable {
    static let patience: TimeInterval = 24 * 3_600

    struct Entry: Codable, Equatable {
        let sample: WorkoutSample
        /// The trip the workout joined.
        let tripId: UUID
        let addedAt: Date

        /// The id of the workout's event.
        var eventId: UUID { WorkoutIdentity.eventId(forWorkout: sample.uuid) }
    }

    /// Oldest first.
    private(set) var entries: [Entry] = []

    /// Lists a workout, unless it is listed already.
    mutating func add(_ sample: WorkoutSample, tripId: UUID, at date: Date) {
        guard !entries.contains(where: { $0.sample.uuid == sample.uuid }) else { return }
        entries.append(Entry(sample: sample, tripId: tripId, addedAt: date))
    }

    func contains(_ workout: UUID) -> Bool {
        entries.contains { $0.sample.uuid == workout }
    }

    mutating func remove(_ workout: UUID) {
        entries.removeAll { $0.sample.uuid == workout }
    }

    /// Takes the workouts of these events off the list.
    mutating func remove(eventIds: Set<UUID>) {
        entries.removeAll { eventIds.contains($0.eventId) }
    }

    mutating func removeAll() {
        entries.removeAll()
    }

    /// Gives up on the workouts listed more than `patience` before `date`, or
    /// on `workout` alone.
    mutating func removeExpired(at date: Date, only workout: UUID? = nil) {
        entries.removeAll {
            date.timeIntervalSince($0.addedAt) > Self.patience && (workout == nil || $0.sample.uuid == workout)
        }
    }

    // MARK: Persistence

    static func load(from defaults: UserDefaults) -> WorkoutRouteBacklog {
        guard let data = defaults.data(forKey: key),
              let backlog = try? JSONDecoder().decode(WorkoutRouteBacklog.self, from: data)
        else { return WorkoutRouteBacklog() }
        return backlog
    }

    func save(to defaults: UserDefaults) {
        guard !entries.isEmpty, let data = try? JSONEncoder().encode(self) else {
            defaults.removeObject(forKey: Self.key)
            return
        }
        defaults.set(data, forKey: Self.key)
    }

    private static let key = "workouts.routeBacklog"
}
