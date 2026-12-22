import Foundation
import Observation

/// Imports the workouts an Apple Watch records during a trip (PRD §4.12):
/// each becomes a `workout` event of that trip, sent like any capture.
///
/// - The switch is off until the owner turns it on, which asks for access to
///   Health and sets the start of the import: the active trip's start, or
///   that moment. Workouts that started earlier are left alone.
/// - Each import reads only what Health gained since the last read, by an
///   anchor kept in `UserDefaults` and saved after the new events.
/// - `WorkoutImportPlan` decides each workout's trip. Workouts outside every
///   trip, or saved by a phone app, are never stored.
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
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let now: () -> Date
    @ObservationIgnored private var lastImport: Task<Void, Never>?

    init(settings: AppSettings, trips: TripManager, store: EventStore, producer: EventProducer,
         source: any WorkoutSource, defaults: UserDefaults = .standard, now: @escaping () -> Date = Date.init) {
        self.settings = settings
        self.trips = trips
        self.store = store
        self.producer = producer
        self.source = source
        self.defaults = defaults
        self.now = now
    }

    var isAvailable: Bool { source.isAvailable }

    // MARK: The switch

    /// Turns the import on or off. Turning it on asks for access, sets the
    /// start of the import and imports. Without access to Health the switch
    /// stays off and `lastSummary` says why.
    func setEnabled(_ on: Bool) async {
        guard on else {
            settings.importWorkouts = false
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
            try await source.requestAccess()
        } catch {
            report(error)
            return
        }
        defaults.set(trips.activeTrip?.startedAt ?? now(), forKey: Key.since)
        settings.importWorkouts = true
        await importNew()
    }

    // MARK: Importing

    /// Reads the workouts Health gained since the last read and stores those
    /// recorded during a trip. Does nothing while the switch is off. A call
    /// made during an import waits for it and then reads again, so a workout
    /// saved meanwhile is not missed.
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
        var added: [Event] = []
        for sample in batch.samples.sorted(by: { $0.start < $1.start }) {
            let plan = WorkoutImportPlan(sample, since: since, trips: trips,
                                         isStored: { [store] in store.event(withId: $0) != nil })
            switch plan {
            case .add(let trip): added.append(save(sample, in: trip))
            case .skip(let reason): result.skipped[reason, default: 0] += 1
            }
        }
        // After the events, so a read cut short is read again.
        if let anchor = batch.anchor { defaults.set(anchor, forKey: Key.anchor) }
        result.added = added.count
        lastImportAt = now()
        lastSummary = result.summary

        for event in added { await producer.trySend(event) }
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

    /// Records a failure. When Health cannot be read at all the switch turns
    /// itself off; otherwise the anchor stays, and the next import reads the
    /// same workouts again.
    private func report(_ error: Error) {
        lastImportAt = now()
        switch error as? WorkoutSourceError {
        case .accessUnavailable(let reason):
            settings.importWorkouts = false
            lastSummary = "Health access is unavailable. \(reason)"
        case .locked:
            lastSummary = "Health data is locked until the phone is unlocked"
        case nil:
            lastSummary = "Import failed: \(error.localizedDescription)"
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
    var skipped: [WorkoutImportPlan.SkipReason: Int] = [:]

    var summary: String {
        var parts: [String] = []
        if added > 0 { parts.append(added == 1 ? "Added 1 workout" : "Added \(added) workouts") }
        for reason in WorkoutImportPlan.SkipReason.allCases {
            guard let count = skipped[reason], count > 0 else { continue }
            parts.append("\(count) \(Self.phrase(for: reason))")
        }
        if parts.isEmpty { return "No workouts found" }
        if added == 0 { parts.insert("No new workouts", at: 0) }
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
