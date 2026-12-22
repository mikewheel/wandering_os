import CoreLocation
import Foundation

/// The parts of location tracking that a trip switches on and off:
/// `LocationStreamEngine` in the app, a fake in `TripLifecycleTests`.
@MainActor
protocol TripTracking: AnyObject {
    var isStreaming: Bool { get }
    func start()
    /// Stops tracking. The task ends once the fixes still buffered have been
    /// handed to the producer; nil when tracking was already off.
    @discardableResult func stop() -> Task<Void, Never>?
}

extension LocationStreamEngine: TripTracking {}

/// Pauses, resumes and ends the active trip: what each does to location
/// tracking, and the marker it sends.
///
/// Each call changes the trip and saves its marker before it returns, so the
/// screen can close at once; nil means there was nothing to do. The returned
/// task ends when the marker has been handed to the producer. It runs with
/// background time from iOS, because once a trip is paused or over, tracking
/// no longer keeps the app running.
///
/// A pause or an end stops tracking. Its marker goes out after the fixes that
/// tracking still held, so the server has them first.
@MainActor
struct TripLifecycle {
    let trips: TripManager
    let store: EventStore
    let producer: EventProducer
    let tracking: any TripTracking
    /// The newest fix in hand, of any age, without waking the radio.
    let latestFix: () -> CLLocation?
    let filter: () -> ZoneFilter
    var now: () -> Date = { Date() }

    /// Gap between `trip_summary` and `trip_end`. Wire timestamps are rounded
    /// to the millisecond, and two times 1 ms apart can round to the same one;
    /// 2 ms apart, the end sorts after the summary wherever `createdAt` is used.
    static let endAfterSummary: TimeInterval = 0.002

    @discardableResult
    func pause() -> Task<Void, Never>? {
        let at = now()
        guard trips.pauseTrip(trackingWasOn: tracking.isStreaming, at: at) else { return nil }
        let lastFixes = tracking.stop()
        let marker = saveMarker(.tripPause, at: at)
        return producer.startSend("Trip pause") {
            await send([marker], after: lastFixes, force: false)
        }
    }

    @discardableResult
    func resume() -> Task<Void, Never>? {
        guard case .resumed(let restartTracking) = trips.resumeTrip() else { return nil }
        let marker = saveMarker(.tripResume, at: now())
        if restartTracking { tracking.start() }
        return producer.startSend("Trip resume") {
            await send([marker], after: nil, force: false)
        }
    }

    /// Ends the trip and stops tracking. A blank summary sends `trip_end`
    /// alone. Both events go out even with auto-send off: a trip end left on
    /// the phone keeps the trip page live.
    @discardableResult
    func end(summary: String = "") -> Task<Void, Never>? {
        guard trips.hasActiveTrip else { return nil }
        let at = now()
        let lastFixes = tracking.stop()
        // Saved while the trip is active, so both carry its id.
        let text = summary.trimmingCharacters(in: .whitespacesAndNewlines)
        let summaryID = text.isEmpty ? nil : store.create(type: .tripSummary, createdAt: at, text: text).id
        let endedAt = summaryID == nil ? at : at.addingTimeInterval(Self.endAfterSummary)
        let marker = saveMarker(.tripEnd, at: endedAt)
        trips.endTrip(at: endedAt)
        let events = [summaryID, marker].compactMap { $0 }
        return producer.startSend("Trip end") {
            await send(events, after: lastFixes, force: true)
        }
    }

    // MARK: Sending

    /// Saves a marker and keeps automatic passes away from it until `send`
    /// lets it go. Returns its id.
    private func saveMarker(_ type: EventType, at date: Date) -> UUID {
        let marker = store.createTripMarker(type, latestFix: latestFix(), filter: filter(), now: date)
        producer.hold(marker.id)
        return marker.id
    }

    /// Sends the events with these ids in order, the marker last, once the
    /// fixes tracking still held have been sent. `force` sends them with
    /// auto-send off too. Events are looked up by id, because the user can
    /// delete a pause or resume marker meanwhile.
    private func send(_ ids: [UUID], after lastFixes: Task<Void, Never>?, force: Bool) async {
        await lastFixes?.value
        if let marker = ids.last { producer.release(marker) }
        for id in ids {
            guard let event = store.event(withId: id) else { continue }
            if force { await producer.send(event) } else { await producer.trySend(event) }
        }
    }
}

extension TripLifecycle {
    /// The lifecycle wired to the app's services.
    init(trips: TripManager, store: EventStore, producer: EventProducer,
         location: LocationService, engine: LocationStreamEngine, zones: PrivacyZoneStore) {
        self.init(trips: trips, store: store, producer: producer, tracking: engine,
                  latestFix: { CaptureGeotagger.latestFix(location: location, engine: engine) },
                  filter: { zones.filter })
    }
}
