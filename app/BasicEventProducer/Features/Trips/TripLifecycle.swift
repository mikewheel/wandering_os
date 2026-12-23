import CoreLocation
import Foundation

/// The parts of location tracking that a trip switches on and off:
/// `LocationStreamEngine` in the app, a fake in `TripLifecycleTests`.
@MainActor
protocol TripTracking: AnyObject {
    var isStreaming: Bool { get }
    /// True while the phone has not moved since the newest fix.
    var isHoldingPosition: Bool { get }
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
/// A pause or an end stops tracking. Its marker goes out once the fixes that
/// tracking still held, and any others the phone took that are already on
/// their way, have an answer, so the server has them first. Fixes whose send
/// failed are retried after their backoff and can reach the server after the
/// marker. So can the route of a workout, which no marker waits for.
///
/// A marker carries the phone's place when one can be had (PRD §4.11):
/// 1. the newest fix in hand, when it is at most `CaptureLocationPolicy.maxFixAge`
///    old or tracking reports that the phone has not moved since, and it is
///    accurate to `CaptureLocationPolicy.maxMarkerAccuracyMeters`;
/// 2. otherwise a new fix, requested for up to `CaptureLocationPolicy.markerFixTimeout`
///    and left out when vaguer than `CaptureLocationPolicy.maxMarkerAccuracyMeters`;
/// 3. none inside a privacy zone that drops coordinates, or while zones may be
///    missing on the phone, the rule captures use.
@MainActor
struct TripLifecycle {
    let trips: TripManager
    let store: EventStore
    let producer: EventProducer
    let tracking: any TripTracking
    /// The newest fix in hand, of any age, without waking the radio.
    let latestFix: () -> CLLocation?
    /// One new fix, or nil when none arrives in time.
    let requestFix: () async -> CLLocation?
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
        let place = knownPlace()
        let lastFixes = tracking.stop()
        let marker = saveMarker(.tripPause, at: at)
        return producer.startSend("Trip pause") {
            await send([marker], placing: place, at: at, after: lastFixes, force: false)
        }
    }

    @discardableResult
    func resume() -> Task<Void, Never>? {
        let at = now()
        guard case .resumed(let restartTracking) = trips.resumeTrip(at: at) else { return nil }
        let place = knownPlace()
        let marker = saveMarker(.tripResume, at: at)
        if restartTracking { tracking.start() }
        return producer.startSend("Trip resume") {
            await send([marker], placing: place, at: at, after: nil, force: false)
        }
    }

    /// Ends the trip and stops tracking. A blank summary sends `trip_end`
    /// alone. Both events go out even with auto-send off, because a trip end
    /// left on the phone keeps the trip page live; the last fixes then stay
    /// on the phone until they are sent by hand.
    @discardableResult
    func end(summary: String = "") -> Task<Void, Never>? {
        guard trips.hasActiveTrip else { return nil }
        let at = now()
        let place = knownPlace()
        let lastFixes = tracking.stop()
        // Saved while the trip is active, so both carry its id.
        let text = summary.trimmingCharacters(in: .whitespacesAndNewlines)
        let summaryID = text.isEmpty ? nil : store.create(type: .tripSummary, createdAt: at, text: text,
                                                          trip: .active).id
        // Held like the marker, so that it goes out just before the end.
        if let summaryID { producer.hold(summaryID) }
        let endedAt = summaryID == nil ? at : at.addingTimeInterval(Self.endAfterSummary)
        let marker = saveMarker(.tripEnd, at: endedAt)
        trips.endTrip(at: endedAt)
        let events = [summaryID, marker].compactMap { $0 }
        return producer.startSend("Trip end") {
            await send(events, placing: place, at: endedAt, after: lastFixes, force: true)
        }
    }

    /// Requests a fix now when a marker made now would have to wait for one,
    /// so that a tap a moment later finds it in hand.
    func warmUp() async {
        if knownPlace().source(at: now()) == .oneShot { _ = await requestFix() }
    }

    // MARK: Place

    /// What is known about the phone's place at the tap. Read before tracking
    /// stops, because stopping forgets that the phone was at rest.
    private struct KnownPlace {
        let fix: CLLocation?
        let isHeld: Bool

        func source(at date: Date) -> CaptureLocationPolicy.Source {
            guard let fix else { return .oneShot }
            return CaptureLocationPolicy.markerSource(latestFixTimestamp: fix.timestamp,
                                                      horizontalAccuracy: fix.horizontalAccuracy,
                                                      positionHeld: isHeld, now: date)
        }
    }

    private func knownPlace() -> KnownPlace {
        KnownPlace(fix: latestFix(), isHeld: tracking.isHoldingPosition)
    }

    /// The fix for a marker made at `date`, or nil.
    private func fix(for place: KnownPlace, at date: Date) async -> CLLocation? {
        if place.source(at: date) == .reuse { return place.fix }
        guard let found = await requestFix(),
              CaptureLocationPolicy.isAccurateEnoughForMarker(horizontalAccuracy: found.horizontalAccuracy)
        else { return nil }
        return found
    }

    /// Adds the place to a marker that no upload has tried yet. A marker sent
    /// by hand meanwhile keeps the copy the server may have.
    private func attach(_ fix: CLLocation, to marker: Event) {
        guard !marker.mayHaveReachedServer,
              CaptureLocationPolicy.mayAttach(lat: fix.coordinate.latitude, lon: fix.coordinate.longitude,
                                              filter: filter())
        else { return }
        marker.metadata = CaptureLocationPolicy.merged(formMetadata: marker.metadata,
                                                       locationMetadata: LocationService.metadata(for: fix))
        store.save()
    }

    // MARK: Sending

    /// Saves a marker and keeps automatic passes away from it until `send`
    /// lets it go. Returns its id.
    private func saveMarker(_ type: EventType, at date: Date) -> UUID {
        let marker = store.create(type: type, createdAt: date, trip: .active)
        producer.hold(marker.id)
        return marker.id
    }

    /// Finds the marker's place, waits for the answers to the last fixes, then
    /// sends the held events with these ids in order, the marker last. Each
    /// stays held until its turn, so an automatic pass cannot send the end
    /// while its summary is still on its way. `force` sends them with
    /// auto-send off too. Events are looked up by id, because the user can
    /// delete a pause or resume marker meanwhile.
    private func send(_ ids: [UUID], placing place: KnownPlace, at date: Date,
                      after lastFixes: Task<Void, Never>?, force: Bool) async {
        let found = await fix(for: place, at: date)
        await lastFixes?.value
        // Fixes sent just before the tap, by the timer, a capture or an automatic pass, can still be on their way.
        await producer.fixesAnswered()
        guard let marker = ids.last else { return }
        if let found, let event = store.event(withId: marker) { attach(found, to: event) }
        for id in ids {
            producer.release(id)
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
                  requestFix: { try? await location.currentLocation(timeout: CaptureLocationPolicy.markerFixTimeout) },
                  filter: { zones.filter })
    }
}
