import Foundation
import CoreLocation
import CoreMotion
import Observation

/// The location-stream engine (PRD §4.3): distance-filtered capture via
/// `CLLocationUpdate.liveUpdates`, batched upload via `BatchPolicy`, and
/// auto-camp (speed < 0.5 m/s for 5 min → significant-change monitoring,
/// motion activity resumes the profile; camped = emit nothing).
///
/// App-scoped so a session survives navigation and backgrounding
/// (`CLBackgroundActivitySession` + the `location` background mode). When the
/// app stops during a trip, the next launch goes on with a new session
/// (`restartAfterLaunch`).
@MainActor
@Observable
final class LocationStreamEngine: NSObject, @preconcurrency CLLocationManagerDelegate {
    enum Phase: String {
        case idle
        case streaming
        case camped
    }

    /// One live update from CoreLocation.
    struct Update {
        let fix: CLLocation?
        /// Updates are held back because the phone is at rest.
        let isStationary: Bool
    }

    /// The CoreLocation calls that need the owner's permission, replaced in
    /// `LocationStreamEngineTests`.
    struct Host {
        var authorization: @MainActor (CLLocationManager) -> CLAuthorizationStatus
        var requestAuthorization: @MainActor (CLLocationManager) -> Void
        /// Keeps updates coming in the background until the returned closure runs.
        var beginBackgroundSession: @MainActor () -> @MainActor () -> Void
        var liveUpdates: @MainActor (CLLocationUpdate.LiveConfiguration) -> any AsyncSequence<Update, any Error>

        static var coreLocation: Host {
            Host(authorization: { $0.authorizationStatus },
                 requestAuthorization: { $0.requestWhenInUseAuthorization() },
                 beginBackgroundSession: {
                     let session = CLBackgroundActivitySession()
                     return { session.invalidate() }
                 },
                 liveUpdates: { configuration in
                     CLLocationUpdate.liveUpdates(configuration)
                         .map { Update(fix: $0.location, isStationary: $0.stationary) }
                 })
        }
    }

    /// Whether tracking is on is also stored, for `restartAfterLaunch`.
    private(set) var phase: Phase = .idle {
        didSet { defaults.set(isStreaming, forKey: Key.isOn) }
    }
    private(set) var sessionFixCount = 0
    private(set) var bufferedCount = 0
    private(set) var lastFlushAt: Date?
    private(set) var currentSessionId: UUID?
    /// Fixes suppressed inside privacy zones this session (PRD §4.6).
    private(set) var sessionDroppedCount = 0
    /// Freshest fix the stream has seen — "Include Location" captures reuse it
    /// via `CaptureLocationPolicy` instead of waking the radio (PRD §4.9).
    /// Held pre-zone-check (like `LocationService.latest`); nothing queues or
    /// attaches it without its own `ZoneFilter` check.
    private(set) var latestFix: CLLocation?
    var lastError: String?

    var isStreaming: Bool { phase != .idle }

    /// True while the phone has not moved since `latestFix`, so a trip marker
    /// can carry that fix whatever its age.
    var isHoldingPosition: Bool { Self.holdsPosition(phase: phase, stationary: isStationary) }

    /// Camped means no movement since the camp fix. While streaming,
    /// CoreLocation reports when it holds back updates because the phone is
    /// at rest.
    static func holdsPosition(phase: Phase, stationary: Bool) -> Bool {
        switch phase {
        case .idle: return false
        case .streaming: return stationary
        case .camped: return true
        }
    }

    let policy = BatchPolicy()
    /// Speed below which you are "not moving", m/s.
    static let campSpeedThreshold = 0.5
    /// How long you must be still before auto-camp kicks in.
    static let campDwellSeconds: TimeInterval = 5 * 60

    @ObservationIgnored private let settings: AppSettings
    @ObservationIgnored private let store: EventStore
    @ObservationIgnored private let producer: EventProducer
    @ObservationIgnored private let zones: PrivacyZoneStore
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let host: Host

    @ObservationIgnored private var updatesTask: Task<Void, Never>?
    @ObservationIgnored private var flushTimerTask: Task<Void, Never>?
    @ObservationIgnored private var endBackgroundSession: (@MainActor () -> Void)?
    @ObservationIgnored private var buffer: [Event] = []
    @ObservationIgnored private var oldestBufferedAt: Date?
    @ObservationIgnored private var lastEmitted: CLLocation?
    @ObservationIgnored private var lowSpeedSince: Date?
    @ObservationIgnored private var campStartedAt: Date?
    @ObservationIgnored private var campLocation: CLLocation?
    /// The last live update said CoreLocation holds back updates because the
    /// phone is at rest.
    @ObservationIgnored private var isStationary = false
    @ObservationIgnored private let motionManager = CMMotionActivityManager()
    /// Wakes the engine from camp on a significant location change; also carries
    /// the background-location flags the PRD asks for.
    @ObservationIgnored private let wakeManager = CLLocationManager()

    init(settings: AppSettings, store: EventStore, producer: EventProducer, zones: PrivacyZoneStore,
         defaults: UserDefaults = .standard, host: Host = .coreLocation) {
        self.settings = settings
        self.store = store
        self.producer = producer
        self.zones = zones
        self.defaults = defaults
        self.host = host
        super.init()
        wakeManager.delegate = self
    }

    // MARK: Session lifecycle

    func start() {
        guard phase == .idle else { return }
        // A position inside a zone the phone does not know would be queued.
        guard zones.areKnown else {
            lastError = LocationError.zonesUnknown.errorDescription
            return
        }
        let status = host.authorization(wakeManager)
        if status == .notDetermined { host.requestAuthorization(wakeManager) }
        if status == .denied || status == .restricted {
            lastError = LocationError.denied.errorDescription
            return
        }

        currentSessionId = UUID()   // fresh streamSessionId per session (PRD §4.1)
        sessionFixCount = 0
        sessionDroppedCount = 0
        lastError = nil
        lastEmitted = nil
        lowSpeedSince = nil
        phase = .streaming

        endBackgroundSession = host.beginBackgroundSession()
        wakeManager.allowsBackgroundLocationUpdates = true
        wakeManager.showsBackgroundLocationIndicator = true

        startLiveUpdates()
        startFlushTimer()
    }

    /// Starts tracking again when it was on as the app stopped and a trip is
    /// under way and not paused. Otherwise tracking stays off, at later
    /// launches too, until it is switched on or a trip is resumed.
    ///
    /// The trip may have been deleted on the website meanwhile, so `tripState`
    /// asks the server about it. The root view asks too, but a launch in the
    /// background has none. The returned task ends with the answer.
    ///
    /// Called from `didFinishLaunching`: iOS shows no screen when it launches
    /// the app in the background, and lets the app take up its background
    /// session again only in the first seconds. With none to take up, as when
    /// Health launches the app after a restart of the phone, the new session
    /// gets no position until the app is opened, and holds from then on.
    @discardableResult
    func restartAfterLaunch(during trips: TripManager, asking tripState: TripStateService) -> Task<Void, Never>? {
        // Before the first unlock after a restart of the phone nothing stored
        // can be read, so this reads false, and nothing is written.
        guard defaults.bool(forKey: Key.isOn) else { return nil }
        if let trip = trips.activeTrip, trip.pausedAt == nil, !trips.isDeleted(trip.id) {
            start()
        }
        guard isStreaming else {
            defaults.set(false, forKey: Key.isOn)
            return nil
        }
        return Task { await tripState.checkActiveTrip() }
    }

    /// Stops tracking. The returned task ends once the fixes still buffered
    /// have been handed to the producer; nil when tracking was already off.
    @discardableResult
    func stop() -> Task<Void, Never>? {
        guard phase != .idle else { return nil }
        updatesTask?.cancel()
        updatesTask = nil
        flushTimerTask?.cancel()
        flushTimerTask = nil
        stopCampMonitoring()
        endBackgroundSession?()
        endBackgroundSession = nil
        wakeManager.allowsBackgroundLocationUpdates = false
        phase = .idle
        isStationary = false
        return Task { await flush() }
    }

    /// Piggyback flush when any non-stream event is captured (PRD §4.3).
    func flushOnCapture() async {
        guard policy.shouldFlush(trigger: .otherEventCaptured,
                                 bufferedCount: buffer.count,
                                 oldestBufferedAt: oldestBufferedAt) else { return }
        await flush()
    }

    /// Fixes saved to the Outbox but still held for the next batch.
    var bufferedFixIDs: Set<UUID> { Set(buffer.filter(\.isStored).map(\.id)) }

    // MARK: Live updates

    private func startLiveUpdates() {
        let configuration = settings.locationProfile.liveConfiguration
        updatesTask?.cancel()
        isStationary = false
        updatesTask = Task { [weak self, host] in
            do {
                for try await update in host.liveUpdates(configuration) {
                    guard let self, self.phase == .streaming, !Task.isCancelled else { break }
                    self.isStationary = update.isStationary
                    guard let fix = update.fix else { continue }
                    self.handle(fix)
                }
            } catch {
                self?.lastError = error.localizedDescription
            }
        }
    }

    private func handle(_ fix: CLLocation) {
        latestFix = fix
        // A session can begin with the last position CoreLocation knew, from
        // before the app was closed or the trip was paused. It tells neither
        // where the phone is now nor how long it has been at rest.
        if lastEmitted == nil, Date().timeIntervalSince(fix.timestamp) > CaptureLocationPolicy.maxFixAge { return }
        updateCampDwell(with: fix)

        // Client capture-drop (PRD §4.6): fixes inside any privacy zone are
        // never queued. The route gap is the feature.
        if zones.filter.excludes(lat: fix.coordinate.latitude, lon: fix.coordinate.longitude) {
            sessionDroppedCount += 1
            return
        }

        // Engine-side distance filter (liveUpdates has no distanceFilter knob).
        if let lastEmitted, fix.distance(from: lastEmitted) < settings.locationProfile.distanceFilterMeters {
            return
        }
        emit(fix)
    }

    private func emit(_ fix: CLLocation) {
        lastEmitted = fix
        // Buffered fixes are persisted immediately (they show in the Outbox as
        // pending) but upload as one `events` batch, not one POST per fix.
        let event = store.create(type: .locationStream,
                                 metadata: LocationService.metadata(for: fix),
                                 streamSessionId: currentSessionId,
                                 trip: .active)
        buffer.append(event)
        bufferedCount = buffer.count
        if oldestBufferedAt == nil { oldestBufferedAt = Date() }
        sessionFixCount += 1

        if policy.shouldFlush(trigger: .fixBuffered,
                              bufferedCount: buffer.count,
                              oldestBufferedAt: oldestBufferedAt) {
            Task { await flush() }
        }
    }

    // MARK: Batched flush

    private func startFlushTimer() {
        flushTimerTask?.cancel()
        flushTimerTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(10))
                guard let self else { return }
                if self.policy.shouldFlush(trigger: .timerTick,
                                           bufferedCount: self.buffer.count,
                                           oldestBufferedAt: self.oldestBufferedAt) {
                    await self.flush()
                }
            }
        }
    }

    private func flush() async {
        guard !buffer.isEmpty else { return }
        let batch = buffer
        buffer = []
        bufferedCount = 0
        oldestBufferedAt = nil
        await producer.trySendBatch(batch)
        lastFlushAt = Date()
    }

    // MARK: Auto-camp

    private func updateCampDwell(with fix: CLLocation) {
        guard phase == .streaming else { return }
        let speed = fix.speed
        if speed >= 0, speed < Self.campSpeedThreshold {
            if lowSpeedSince == nil { lowSpeedSince = fix.timestamp }
            if let since = lowSpeedSince,
               fix.timestamp.timeIntervalSince(since) >= Self.campDwellSeconds {
                enterCamp(at: fix)
            }
        } else {
            lowSpeedSince = nil
        }
    }

    private func enterCamp(at fix: CLLocation) {
        guard phase == .streaming else { return }
        phase = .camped
        lowSpeedSince = nil
        campStartedAt = Date()
        campLocation = fix
        updatesTask?.cancel()
        updatesTask = nil
        Task { await flush() }

        // Camped = emit nothing; wake on significant change or motion.
        wakeManager.startMonitoringSignificantLocationChanges()
        if CMMotionActivityManager.isActivityAvailable() {
            motionManager.startActivityUpdates(to: .main) { [weak self] activity in
                guard let activity, activity.confidence != .low,
                      activity.walking || activity.running || activity.cycling || activity.automotive
                else { return }
                Task { @MainActor in self?.resumeFromCamp() }
            }
        }
    }

    private func resumeFromCamp() {
        guard phase == .camped else { return }
        stopCampMonitoring()
        phase = .streaming
        startLiveUpdates()
    }

    private func stopCampMonitoring() {
        wakeManager.stopMonitoringSignificantLocationChanges()
        motionManager.stopActivityUpdates()
        lowSpeedSince = nil
        registerOvernightCampIfNeeded()
    }

    /// PRD §4.6 creation path 3: an overnight camp dwell (> 6 h spanning
    /// 00:00–05:00 local) queues an auto-prompt for the next foreground.
    private func registerOvernightCampIfNeeded() {
        defer {
            campStartedAt = nil
            campLocation = nil
        }
        guard let start = campStartedAt, let campFix = campLocation,
              OvernightDwell.qualifies(start: start, end: Date()) else { return }
        Task { [zones] in
            let locality = await ReverseGeocoder.locality(for: campFix)
            zones.registerOvernightCamp(at: campFix.coordinate, locality: locality)
        }
    }

    // MARK: CLLocationManagerDelegate (camp wake)

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        // A significant location change while camped means we're moving again.
        if phase == .camped { resumeFromCamp() }
    }

    func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        // Significant-change wake errors are non-fatal; motion wake still runs.
    }

    private enum Key {
        static let isOn = "locationStream.isOn"
    }
}
