import CoreLocation
import Foundation
import Observation

/// Imports the workouts an Apple Watch records during a trip (PRD §4.12):
/// each becomes a `workout` event of that trip, sent like any capture, and
/// with routes on, the points of its route become fixes of the trip.
///
/// - The switch is off until the owner turns it on, which asks for access to
///   Health and sets the start of the import: the active trip's start, or
///   that moment outside a trip. Workouts that started earlier are left
///   alone. Turned back on during the trip it was turned off in, by the
///   owner or because Health could not be read, the import keeps its start
///   and leaves out the workouts recorded, in full or in part, while it was
///   off.
/// - Each import reads only what Health gained since the last read, by an
///   anchor kept in `UserDefaults` and saved after the new events.
/// - `WorkoutImportPlan` decides each workout's trip. Workouts outside every
///   trip or in a deleted one, or saved by a phone app, are never stored.
/// - An outdoor workout added while routes are on, or by the import that
///   turns the workout import on, waits in `WorkoutRouteBacklog` until its
///   route is read. The first look for it after 24 hours is the last.
///   Turning either switch off drops the routes still to come.
///   Routes are read while their own switch is on (`canTakeRoute`).
///   `WorkoutRoutePlan` picks the points, with the privacy zones as they are
///   at that moment. While zones may be missing on the phone no route is
///   read, and none is given up.
/// - The route of a deleted workout is not read. A deletion on the phone drops
///   it at once. The server is asked about a deletion on the website before
///   each read, and without its answer the route waits. A workout that was
///   only removed from the phone keeps its route if the server has received it.
/// - An import runs when the app becomes active, on "Import now", and when
///   Health reports a new workout, which can wake the app in the background.
///   Health hears back once the new workouts are stored, and the questions
///   to the server, the routes and the sends go on under background time of
///   their own: HealthKit stops waking an app that fails to answer three
///   times.
/// - Imports store their workouts one at a time, in the order they were asked
///   for, and their routes likewise, so no workout waits for the routes of an
///   earlier import. Each import then sends what it stored.
@MainActor
@Observable
final class WorkoutImporter {
    private(set) var isImporting = false
    /// True while Health is asked for access. The switches wait for its
    /// answer, and are free again during the import that follows.
    private(set) var isRequestingAccess = false
    private(set) var lastImportAt: Date?
    /// What the last import did, or why it failed.
    private(set) var lastSummary: String?
    /// The workouts whose routes the last import left to come, and those among
    /// them that the server gave no answer about. One that leaves the backlog
    /// leaves both.
    private var routesWaiting: Set<UUID> = []
    private var routesUnanswered: Set<UUID> = []

    @ObservationIgnored private let settings: AppSettings
    @ObservationIgnored private let trips: TripManager
    @ObservationIgnored private let store: EventStore
    @ObservationIgnored private let producer: EventProducer
    @ObservationIgnored private let source: any WorkoutSource
    /// The privacy zones as they are when it is called.
    @ObservationIgnored private let filter: () -> ZoneFilter
    @ObservationIgnored private let eventState: EventStateService
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let now: () -> Date
    @ObservationIgnored private var lastImport: Import?

    init(settings: AppSettings, trips: TripManager, store: EventStore, producer: EventProducer,
         source: any WorkoutSource, filter: @escaping () -> ZoneFilter, eventState: EventStateService,
         defaults: UserDefaults = .standard, now: @escaping () -> Date = Date.init) {
        self.settings = settings
        self.trips = trips
        self.store = store
        self.producer = producer
        self.source = source
        self.filter = filter
        self.eventState = eventState
        self.defaults = defaults
        self.now = now
        // The store calls this before it saves, so no route outlives its workout if the app stops in between.
        store.onDeletedForGood = { [weak self] ids in self?.updateBacklog { $0.remove(eventIds: Set(ids)) } }
    }

    /// False on a device without Health data, where Settings disables the switch.
    var isAvailable: Bool { source.isAvailable }

    /// Whether a route is still to come that no import reads for now, because
    /// privacy zones may be missing on the phone.
    var routesWaitForZones: Bool { settings.importWorkoutRoutes && !routesWaiting.isEmpty && !filter().isComplete }

    /// Whether the last import left a route to come because the server could
    /// not be asked about its workout.
    var routesWaitForServer: Bool { settings.importWorkoutRoutes && !routesUnanswered.isEmpty }

    // MARK: The switches

    /// Turns the import on or off. Turning it on asks for access, sets the
    /// start of the import and imports. Without access to Health the switch
    /// stays off and `lastSummary` says why. Turning it off drops the routes
    /// still to come.
    func setEnabled(_ on: Bool) async {
        guard on else {
            switchOff()
            updateBacklog { $0.removeAll() }
            return
        }
        guard !settings.importWorkouts, !isRequestingAccess else { return }
        guard source.isAvailable else {
            lastSummary = "Health data is not available on this device"
            return
        }
        guard await requestAccess(includingRoutes: settings.importWorkoutRoutes) else { return }
        setImportStart()
        settings.importWorkouts = true
        startObserving()
        // The routes switch shows only once this one is on, so the workouts
        // this import adds wait for their routes as if routes were on.
        await importNew(listingEveryRoute: true)
    }

    /// Imports each time Health gains a workout, with the app in the
    /// background too. Called at every launch (`LaunchWork`); does nothing
    /// while the switch is off.
    func startObserving() {
        guard settings.importWorkouts, source.isAvailable else { return }
        source.observe { [weak self] in
            guard let self else { return }
            let new = startImport(listingEveryRoute: false)
            // Background time is asked for before Health hears back, so the routes and the sends can finish.
            producer.startSend("Workout import") { await self.send(new.all.value) }
            _ = await new.workouts.value
        }
    }

    /// Turns the import of routes on or off. Turning it on, which needs the
    /// workout import on, asks for access to routes and imports. Turning it
    /// off drops the routes still to come, so they stay on the phone.
    func setRoutesEnabled(_ on: Bool) async {
        guard on else {
            settings.importWorkoutRoutes = false
            updateBacklog { $0.removeAll() }
            return
        }
        guard settings.importWorkouts, !settings.importWorkoutRoutes, !isRequestingAccess else { return }
        guard await requestAccess(includingRoutes: true) else { return }
        settings.importWorkoutRoutes = true
        await importNew()
    }

    /// Turns the workout import off, at the owner's tap or when Health
    /// cannot be read at all. A switch that was on notes the moment and the
    /// active trip, so that turned back on in that trip the import keeps its
    /// start and leaves out what was recorded meanwhile. A switch already
    /// off keeps the moment it went off.
    private func switchOff() {
        if settings.importWorkouts {
            defaults.set(trips.activeTrip?.id.uuidString, forKey: Key.offDuringTrip)
            defaults.set(now(), forKey: Key.offAt)
        }
        settings.importWorkouts = false
        source.stopObserving()
    }

    /// Asks Health for access, with both switches held until it answers.
    /// False when Health cannot be read, with the reason in `lastSummary`.
    private func requestAccess(includingRoutes: Bool) async -> Bool {
        isRequestingAccess = true
        defer { isRequestingAccess = false }
        do {
            try await source.requestAccess(includingRoutes: includingRoutes)
            return true
        } catch {
            report(error)
            return false
        }
    }

    // MARK: Importing

    /// Reads the workouts Health gained since the last read and stores those
    /// recorded during a trip, then the routes still to come. Does nothing
    /// while the switch is off. A call made during an import reads again, so a
    /// workout saved meanwhile is not missed.
    func importNew() async {
        await importNew(listingEveryRoute: false)
    }

    private func importNew(listingEveryRoute: Bool) async {
        await send(startImport(listingEveryRoute: listingEveryRoute).all.value)
    }

    /// An import under way, which stores the new workouts and then the routes
    /// still to come.
    private struct Import {
        /// Ends once the workouts are stored.
        let workouts: Task<Result<NewWorkouts, Error>?, Never>
        /// Ends once the routes are stored too.
        let all: Task<Stored, Never>
    }

    /// The workouts an import stored, and what it did so far.
    private struct NewWorkouts {
        /// Ids, as the owner can delete a workout during the route reads.
        var ids: [UUID] = []
        var result = WorkoutImportResult()
    }

    /// What an import stored, to be sent.
    private struct Stored {
        var workoutIds: [UUID] = []
        var hasFixes = false
    }

    /// Reads and stores, each part after the same part of the imports asked
    /// for earlier. `listingEveryRoute` lists the outdoor workouts added for
    /// their routes with routes off too.
    private func startImport(listingEveryRoute: Bool) -> Import {
        let previous = lastImport
        let workouts = Task {
            _ = await previous?.workouts.value
            return await importWorkouts(listingEveryRoute: listingEveryRoute)
        }
        let all = Task {
            _ = await previous?.all.value
            let stored = await finishImport(of: workouts.value)
            if lastImport?.workouts == workouts { isImporting = false }
            return stored
        }
        let new = Import(workouts: workouts, all: all)
        lastImport = new
        return new
    }

    private func send(_ stored: Stored) async {
        // Looked up again, as the owner can delete a workout before it goes out.
        for event in stored.workoutIds.compactMap(store.event(withId:)) { await producer.trySend(event) }
        // Fixes travel 20 to a request, as the phone's own do after a gap.
        if stored.hasFixes { await producer.resendDue() }
    }

    /// The first part of an import. Nil while the import is off.
    private func importWorkouts(listingEveryRoute: Bool) async -> Result<NewWorkouts, Error>? {
        guard settings.importWorkouts, source.isAvailable else { return nil }
        isImporting = true

        let since = self.since
        let batch: WorkoutBatch
        do {
            batch = try await source.workouts(since: since, anchor: defaults.data(forKey: Key.anchor))
        } catch {
            return .failure(error)
        }
        // The owner can turn the import off during the read.
        guard settings.importWorkouts else { return nil }

        var new = NewWorkouts()
        var outdoor: [(sample: WorkoutSample, tripId: UUID)] = []
        let offPeriods = self.offPeriods
        for sample in batch.samples.sorted(by: { $0.start < $1.start }) {
            let plan = WorkoutImportPlan(sample, since: since, offPeriods: offPeriods, trips: trips,
                                         isStored: { [store] in store.event(withId: $0) != nil })
            switch plan {
            case .add(let trip):
                new.ids.append(save(sample, in: trip).id)
                if sample.indoor != true { outdoor.append((sample, trip.id)) }
            case .skip(let reason):
                new.result.skipped[reason, default: 0] += 1
            }
        }
        if settings.importWorkoutRoutes || listingEveryRoute {
            updateBacklog { backlog in
                for workout in outdoor { backlog.add(workout.sample, tripId: workout.tripId, at: now()) }
            }
        }
        // After the events, so a read cut short is read again.
        if let anchor = batch.anchor { defaults.set(anchor, forKey: Key.anchor) }
        new.result.added = new.ids.count
        return .success(new)
    }

    /// The second part of an import: the routes still to come, then the
    /// summary, or the reason when the workouts could not be read.
    private func finishImport(of read: Result<NewWorkouts, Error>?) async -> Stored {
        let workouts: NewWorkouts
        switch read {
        case .success(let new)?: workouts = new
        case .failure(let error)?:
            report(error)
            return Stored()
        case nil: return Stored()
        }
        var result = workouts.result
        var fixes: [Event] = []
        var unanswered: Set<UUID> = []
        if settings.importWorkoutRoutes {
            fixes = await importRoutes(into: &result, unanswered: &unanswered)
        } else if filter().isComplete {
            updateBacklog { $0.removeExpired(at: now()) }
        }
        // Asked again, as the owner can turn routes off during the reads.
        routesWaiting = settings.importWorkoutRoutes
            ? Set(WorkoutRouteBacklog.load(from: defaults).entries
                .filter { !trips.isDeleted($0.tripId) }.map(\.sample.uuid))
            : []
        routesUnanswered = unanswered.intersection(routesWaiting)
        result.routesWaiting = routesWaiting.count
        result.routePoints = fixes.count
        lastImportAt = now()
        lastSummary = result.summary
        return Stored(workoutIds: workouts.ids, hasFixes: !fixes.isEmpty)
    }

    /// Sets what an import turned on now covers. Turned back on during the
    /// trip it was turned off in, the import keeps its start and adds the
    /// time it was off to `offPeriods`. Otherwise it starts at the active
    /// trip's start, so the workouts recorded earlier in the trip join it, or
    /// outside a trip at this moment.
    private func setImportStart() {
        let offAt = defaults.object(forKey: Key.offAt) as? Date
        let offDuringTrip = defaults.string(forKey: Key.offDuringTrip)
        defaults.removeObject(forKey: Key.offAt)
        defaults.removeObject(forKey: Key.offDuringTrip)
        if let trip = trips.activeTrip, let offAt, offDuringTrip == trip.id.uuidString {
            offPeriods.append(DateInterval(start: offAt, end: max(offAt, now())))
        } else {
            defaults.set(trips.activeTrip?.startedAt ?? now(), forKey: Key.since)
            offPeriods = []
        }
    }

    /// The start of the import. Set when the switch is turned on; a phone
    /// whose switch is on without one starts now.
    private var since: Date {
        if let since = defaults.object(forKey: Key.since) as? Date { return since }
        let start = now()
        defaults.set(start, forKey: Key.since)
        return start
    }

    /// The stretches since the start of the import in which the switch was
    /// off, each from the moment it went off to the moment it came back on.
    /// Workouts recorded, in full or in part, in one are left alone.
    private var offPeriods: [DateInterval] {
        get {
            guard let data = defaults.data(forKey: Key.offPeriods) else { return [] }
            return (try? JSONDecoder().decode([DateInterval].self, from: data)) ?? []
        }
        set {
            guard !newValue.isEmpty, let data = try? JSONEncoder().encode(newValue) else {
                defaults.removeObject(forKey: Key.offPeriods)
                return
            }
            defaults.set(data, forKey: Key.offPeriods)
        }
    }

    private func save(_ sample: WorkoutSample, in trip: TripRecord) -> Event {
        let envelope = WorkoutEnvelope(sample)
        return store.create(id: WorkoutIdentity.eventId(forWorkout: sample.uuid), type: .workout,
                            createdAt: sample.start, text: envelope.text, metadata: envelope.metadata,
                            tzOffsetMin: envelope.tzOffsetMin, trip: .fixed(trip.id), capturedHere: false)
    }

    // MARK: Routes

    /// Reads the routes still to come, stores the points kept and returns
    /// them. The server is asked first which of the workouts were deleted, and
    /// the route of a workout it gives no answer about waits for the next
    /// import. A route that is missing, or whose read fails, keeps waiting, and
    /// is given up by the first look more than 24 hours after its workout was
    /// listed. Health locked or out of reach fails every read, so it ends the
    /// reads, and the routes left wait for the next import.
    private func importRoutes(into result: inout WorkoutImportResult,
                              unanswered: inout Set<UUID>) async -> [Event] {
        let waiting = WorkoutRouteBacklog.load(from: defaults).entries.filter(canTakeRoute)
        var fixes: [Event] = []
        var serverAnswers = true
        for start in stride(from: 0, to: waiting.count, by: Self.questionsAtOnce) {
            let group = waiting[start...].prefix(Self.questionsAtOnce)
            let answered = serverAnswers ? await removeDeleted(group) : []
            serverAnswers = !answered.isEmpty
            for entry in group {
                // The owner can turn routes off, or delete the workout or its trip, during the questions.
                guard canTakeRoute(of: entry) else { continue }
                guard answered.contains(entry.sample.uuid) else {
                    unanswered.insert(entry.sample.uuid)
                    continue
                }
                let route: [CLLocation]?
                do {
                    route = try await source.route(ofWorkout: entry.sample.uuid)
                } catch {
                    result.routeError = Self.describe(error)
                    // Any failure but `WorkoutSourceError` counts as this route's own.
                    if error is WorkoutSourceError { return fixes }
                    route = nil
                }
                // The same can happen during the read.
                guard canTakeRoute(of: entry) else { continue }
                if let route {
                    fixes += save(route, of: entry)
                    updateBacklog { $0.remove(entry.sample.uuid) }
                } else {
                    updateBacklog { $0.removeExpired(at: now(), only: entry.sample.uuid) }
                }
            }
        }
        return fixes
    }

    /// The server runs ten requests at a time, the phone's uploads among them.
    /// Several at once, so that a server that does not answer costs an import
    /// the time of one question: no other group is asked about after it.
    private static let questionsAtOnce = 4

    /// Asks the server which of these workouts were deleted, takes those off
    /// the list, and returns the workouts it answered about.
    private func removeDeleted(_ group: ArraySlice<WorkoutRouteBacklog.Entry>) async -> Set<UUID> {
        let questions = group.map { entry in
            Task { await eventState.wasDeleted(entry.eventId, ofTrip: entry.tripId) }
        }
        var answered: Set<UUID> = []
        for (entry, question) in zip(group, questions) {
            guard let wasDeleted = await question.value else { continue }
            answered.insert(entry.sample.uuid)
            if wasDeleted { updateBacklog { $0.remove(entry.sample.uuid) } }
        }
        return answered
    }

    /// Whether the route of a listed workout may be read and stored now, as
    /// far as the phone knows: routes are on, every privacy zone is there, and
    /// neither the workout nor its trip is deleted. A workout known to be
    /// deleted on the website, or whose trip the server has deleted, leaves the
    /// list. One whose trip's deletion still waits on the phone stays listed,
    /// since that trip can come back, and so does one that has only left the
    /// phone, which the published page still shows.
    private func canTakeRoute(of entry: WorkoutRouteBacklog.Entry) -> Bool {
        let workout = entry.sample.uuid
        let event = store.event(withId: entry.eventId)
        if event?.deletedOnWebsite == true || trips.deletedMark(of: entry.tripId) == .confirmed {
            updateBacklog { $0.remove(workout) }
        }
        return settings.importWorkoutRoutes && filter().isComplete && !trips.isDeleted(entry.tripId)
            && WorkoutRouteBacklog.load(from: defaults).contains(workout)
    }

    /// Changes the stored list of routes still to come. Read and written
    /// with no suspension between, so a switch turned off during an import
    /// is not undone by it.
    private func updateBacklog(_ change: (inout WorkoutRouteBacklog) -> Void) {
        var backlog = WorkoutRouteBacklog.load(from: defaults)
        change(&backlog)
        backlog.save(to: defaults)
        let listed = Set(backlog.entries.map(\.sample.uuid))
        routesWaiting.formIntersection(listed)
        routesUnanswered.formIntersection(listed)
    }

    private func save(_ route: [CLLocation], of entry: WorkoutRouteBacklog.Entry) -> [Event] {
        let times = route.map(\.timestamp)
        guard let first = times.min(), let last = times.max() else { return [] }
        let window = WorkoutRoutePlan.overlapWindow
        let plan = WorkoutRoutePlan(route: route, of: entry.sample, tripId: entry.tripId, trips: trips,
                                    zones: filter(),
                                    phoneFixTimes: store.phoneFixTimes(from: first - window, to: last + window),
                                    markedPauses: store.markedPauses(ofTrip: entry.tripId),
                                    removedPhoneTrack: store.removedPhoneTrack(from: first - window,
                                                                               to: last + window))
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
    /// turn off (`switchOff`); otherwise the anchor stays, and the next
    /// import reads the same workouts again.
    private func report(_ error: Error) {
        lastImportAt = now()
        switch error as? WorkoutSourceError {
        case .accessUnavailable(let reason):
            switchOff()
            settings.importWorkoutRoutes = false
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
        /// The trip during which the switch was turned off, until it is turned back on.
        static let offDuringTrip = "workouts.offDuringTrip"
        /// When the switch was turned off, until it is turned back on.
        static let offAt = "workouts.offAt"
        static let offPeriods = "workouts.offPeriods"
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
        case .whileImportOff: return "recorded while the import was off"
        case .alreadyStored: return "already added"
        case .outsideTrip: return "outside a trip"
        }
    }
}
