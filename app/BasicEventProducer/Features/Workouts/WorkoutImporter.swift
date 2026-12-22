import CoreLocation
import Foundation
import Observation

/// Imports the workouts an Apple Watch records during a trip (PRD §4.12):
/// each becomes a `workout` event of that trip, sent like any capture, and
/// with routes on, the points of its route become fixes of the trip.
///
/// - The switch is off until the owner turns it on, which asks for access to
///   Health and sets the start of the import: the active trip's start, or
///   that moment. Workouts that started earlier are left alone.
/// - Each import reads only what Health gained since the last read, by an
///   anchor kept in `UserDefaults` and saved after the new events.
/// - `WorkoutImportPlan` decides each workout's trip. Workouts outside every
///   trip, or saved by a phone app, are never stored.
/// - An outdoor workout waits in `WorkoutRouteBacklog` until its route is
///   read. After 24 hours the next import reads it once more and gives it
///   up. Routes are read while their own switch is on, and only for workouts
///   still on the phone. `WorkoutRoutePlan` picks the points, with the
///   privacy zones as they are at that moment.
/// - An import runs when the app becomes active, on "Import now", and when
///   Health reports a new workout, which can wake the app in the background.
/// - Imports run one at a time, in the order they were asked for.
@MainActor
@Observable
final class WorkoutImporter {
    private(set) var isImporting = false
    private(set) var isRequestingAccess = false
    private(set) var lastImportAt: Date?
    /// What the last import did, or why it failed.
    private(set) var lastSummary: String?

    @ObservationIgnored private let settings: AppSettings
    @ObservationIgnored private let trips: TripManager
    @ObservationIgnored private let store: EventStore
    @ObservationIgnored private let producer: EventProducer
    @ObservationIgnored private let source: any WorkoutSource
    @ObservationIgnored private let zones: PrivacyZoneStore
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let now: () -> Date
    @ObservationIgnored private var lastImport: Task<Void, Never>?

    init(settings: AppSettings, trips: TripManager, store: EventStore, producer: EventProducer,
         source: any WorkoutSource, zones: PrivacyZoneStore, defaults: UserDefaults = .standard,
         now: @escaping () -> Date = Date.init) {
        self.settings = settings
        self.trips = trips
        self.store = store
        self.producer = producer
        self.source = source
        self.zones = zones
        self.defaults = defaults
        self.now = now
    }

    var isAvailable: Bool { source.isAvailable }

    // MARK: The switches

    /// Turns the import on or off. Turning it on asks for access, sets the
    /// start of the import and imports. Without access to Health the switch
    /// stays off and `lastSummary` says why.
    func setEnabled(_ on: Bool) async {
        guard on else {
            settings.importWorkouts = false
            source.stopObserving()
            return
        }
        guard !settings.importWorkouts, !isRequestingAccess else { return }
        guard source.isAvailable else {
            lastSummary = "Health data is not available on this device"
            return
        }
        isRequestingAccess = true
        defer { isRequestingAccess = false }
        do {
            try await source.requestAccess(includingRoutes: settings.importWorkoutRoutes)
        } catch {
            report(error)
            return
        }
        defaults.set(trips.activeTrip?.startedAt ?? now(), forKey: Key.since)
        settings.importWorkouts = true
        startObserving()
        await importNew()
    }

    /// Imports each time Health gains a workout, with the app in the
    /// background too. Called at launch; does nothing while the switch is off.
    func startObserving() {
        guard settings.importWorkouts, source.isAvailable else { return }
        source.observe { [weak self] in
            guard let self else { return }
            // Background time from iOS, so the new workout can also be sent.
            await producer.startSend("Workout import") { await self.importNew() }.value
        }
    }

    /// Turns the import of routes on or off. Turning it on, which needs the
    /// workout import on, asks for access to routes and imports.
    func setRoutesEnabled(_ on: Bool) async {
        guard on else {
            settings.importWorkoutRoutes = false
            return
        }
        guard settings.importWorkouts, !settings.importWorkoutRoutes, !isRequestingAccess else { return }
        isRequestingAccess = true
        defer { isRequestingAccess = false }
        do {
            try await source.requestAccess(includingRoutes: true)
        } catch {
            report(error)
            return
        }
        settings.importWorkoutRoutes = true
        await importNew()
    }

    // MARK: Importing

    /// Reads the workouts Health gained since the last read and stores those
    /// recorded during a trip, then the routes still to come. Does nothing
    /// while the switch is off. A call made during an import waits for it and
    /// then reads again, so a workout saved meanwhile is not missed.
    func importNew() async {
        let previous = lastImport
        let task = Task {
            await previous?.value
            await runImport()
        }
        lastImport = task
        await task.value
    }

    private func runImport() async {
        guard settings.importWorkouts, source.isAvailable else { return }
        isImporting = true
        defer { isImporting = false }

        let since = self.since
        let batch: WorkoutBatch
        do {
            batch = try await source.workouts(since: since, anchor: defaults.data(forKey: Key.anchor))
        } catch {
            report(error)
            return
        }

        var result = WorkoutImportResult()
        var backlog = WorkoutRouteBacklog.load(from: defaults)
        var added: [Event] = []
        for sample in batch.samples.sorted(by: { $0.start < $1.start }) {
            let plan = WorkoutImportPlan(sample, since: since, trips: trips,
                                         isStored: { [store] in store.event(withId: $0) != nil })
            switch plan {
            case .add(let trip):
                added.append(save(sample, in: trip))
                // Listed with routes off too, so that turning them on soon after still brings the route.
                if sample.indoor != true { backlog.add(sample, tripId: trip.id, at: now()) }
            case .skip(let reason):
                result.skipped[reason, default: 0] += 1
            }
        }
        backlog.save(to: defaults)
        // After the events, so a read cut short is read again.
        if let anchor = batch.anchor { defaults.set(anchor, forKey: Key.anchor) }
        result.added = added.count

        var fixes: [Event] = []
        if settings.importWorkoutRoutes { fixes = await importRoutes(&backlog, into: &result) }
        // After the reads, so a route saved while no import ran is read once more before it is given up.
        backlog.removeExpired(at: now())
        backlog.save(to: defaults)
        if settings.importWorkoutRoutes { result.routesWaiting = backlog.entries.count }
        lastImportAt = now()
        lastSummary = result.summary

        for event in added { await producer.trySend(event) }
        // Fixes travel 20 to a request, as the phone's own do after a gap.
        if !fixes.isEmpty { await producer.resendDue() }
    }

    /// The start of the import. Set when the switch is turned on; a phone
    /// whose switch is on without one starts now.
    private var since: Date {
        if let since = defaults.object(forKey: Key.since) as? Date { return since }
        let start = now()
        defaults.set(start, forKey: Key.since)
        return start
    }

    private func save(_ sample: WorkoutSample, in trip: TripRecord) -> Event {
        let envelope = WorkoutEnvelope(sample)
        return store.create(id: WorkoutIdentity.eventId(forWorkout: sample.uuid), type: .workout,
                            createdAt: sample.start, text: envelope.text, metadata: envelope.metadata,
                            tzOffsetMin: envelope.tzOffsetMin, trip: .fixed(trip.id), capturedHere: false)
    }

    // MARK: Routes

    /// Reads the routes still to come and stores the points kept. A workout
    /// deleted from the Outbox takes its route with it. A failed read ends
    /// the reads, and the routes left wait for the next import.
    private func importRoutes(_ backlog: inout WorkoutRouteBacklog,
                              into result: inout WorkoutImportResult) async -> [Event] {
        var fixes: [Event] = []
        for entry in backlog.entries {
            let workout = entry.sample.uuid
            guard store.event(withId: WorkoutIdentity.eventId(forWorkout: workout)) != nil else {
                backlog.remove(workout)
                continue
            }
            let route: [CLLocation]?
            do {
                route = try await source.route(ofWorkout: workout)
            } catch {
                result.routeError = Self.describe(error)
                break
            }
            guard let route else { continue }
            fixes += save(route, of: entry)
            backlog.remove(workout)
        }
        result.routePoints = fixes.count
        return fixes
    }

    private func save(_ route: [CLLocation], of entry: WorkoutRouteBacklog.Entry) -> [Event] {
        let times = route.map(\.timestamp)
        guard let first = times.min(), let last = times.max() else { return [] }
        let window = WorkoutRoutePlan.overlapWindow
        let plan = WorkoutRoutePlan(route: route, of: entry.sample, tripId: entry.tripId, trips: trips,
                                    zones: zones.filter,
                                    phoneFixTimes: store.phoneFixTimes(from: first - window, to: last + window))
        return store.savingOnce {
            plan.fixes.map { fix in
                store.create(id: fix.id, type: .locationStream, createdAt: fix.createdAt, metadata: fix.metadata,
                             streamSessionId: plan.sessionId, tzOffsetMin: fix.tzOffsetMin,
                             trip: .fixed(entry.tripId), capturedHere: false)
            }
        }
    }

    // MARK: Failures

    /// Records a failure. When Health cannot be read at all both switches
    /// turn off; otherwise the anchor stays, and the next import reads the
    /// same workouts again.
    private func report(_ error: Error) {
        lastImportAt = now()
        switch error as? WorkoutSourceError {
        case .accessUnavailable(let reason):
            settings.importWorkouts = false
            settings.importWorkoutRoutes = false
            source.stopObserving()
            lastSummary = "Health access is unavailable. \(reason)"
        case .locked:
            lastSummary = "Health data is locked until the phone is unlocked"
        case nil:
            lastSummary = "Import failed: \(error.localizedDescription)"
        }
    }

    private static func describe(_ error: Error) -> String {
        switch error as? WorkoutSourceError {
        case .accessUnavailable(let reason): return reason
        case .locked: return "Health data is locked"
        case nil: return error.localizedDescription
        }
    }

    private enum Key {
        static let since = "workouts.since"
        static let anchor = "workouts.anchor"
    }
}

/// What one import did, as the status line in Settings shows it.
struct WorkoutImportResult: Equatable {
    var added = 0
    var routePoints = 0
    /// Routes still to come, counted while routes are imported.
    var routesWaiting = 0
    var routeError: String?
    var skipped: [WorkoutImportPlan.SkipReason: Int] = [:]

    var summary: String {
        var parts: [String] = []
        if added > 0 { parts.append(added == 1 ? "Added 1 workout" : "Added \(added) workouts") }
        if routePoints > 0 {
            let points = routePoints == 1 ? "1 route point" : "\(routePoints) route points"
            parts.append(added > 0 ? points : "Added \(points)")
        }
        if routesWaiting > 0 {
            parts.append(routesWaiting == 1 ? "1 route still to come" : "\(routesWaiting) routes still to come")
        }
        for reason in WorkoutImportPlan.SkipReason.allCases {
            guard let count = skipped[reason], count > 0 else { continue }
            parts.append("\(count) \(Self.phrase(for: reason))")
        }
        if let routeError { parts.append("Route not read: \(routeError)") }
        if parts.isEmpty { return "No workouts found" }
        if added == 0, routePoints == 0 { parts.insert("No new workouts", at: 0) }
        return parts.joined(separator: " · ")
    }

    private static func phrase(for reason: WorkoutImportPlan.SkipReason) -> String {
        switch reason {
        case .notFromWatch: return "not from an Apple Watch"
        case .beforeImportStart: return "from before the import was on"
        case .alreadyStored: return "already added"
        case .outsideTrip: return "outside a trip"
        }
    }
}
