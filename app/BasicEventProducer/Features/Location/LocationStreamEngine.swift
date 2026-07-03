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
/// (`CLBackgroundActivitySession` + the `location` background mode).
@MainActor
@Observable
final class LocationStreamEngine: NSObject, @preconcurrency CLLocationManagerDelegate {
    enum Phase: String {
        case idle
        case streaming
        case camped
    }

    private(set) var phase: Phase = .idle
    private(set) var sessionFixCount = 0
    private(set) var bufferedCount = 0
    private(set) var lastFlushAt: Date?
    private(set) var currentSessionId: UUID?
    var lastError: String?

    var isStreaming: Bool { phase != .idle }

    let policy = BatchPolicy()
    /// Speed below which you are "not moving", m/s.
    static let campSpeedThreshold = 0.5
    /// How long you must be still before auto-camp kicks in.
    static let campDwellSeconds: TimeInterval = 5 * 60

    @ObservationIgnored private let settings: AppSettings
    @ObservationIgnored private let store: EventStore
    @ObservationIgnored private let producer: EventProducer

    @ObservationIgnored private var updatesTask: Task<Void, Never>?
    @ObservationIgnored private var flushTimerTask: Task<Void, Never>?
    @ObservationIgnored private var backgroundSession: CLBackgroundActivitySession?
    @ObservationIgnored private var buffer: [Event] = []
    @ObservationIgnored private var oldestBufferedAt: Date?
    @ObservationIgnored private var lastEmitted: CLLocation?
    @ObservationIgnored private var lowSpeedSince: Date?
    @ObservationIgnored private let motionManager = CMMotionActivityManager()
    /// Wakes the engine from camp on a significant location change; also carries
    /// the background-location flags the PRD asks for.
    @ObservationIgnored private let wakeManager = CLLocationManager()

    init(settings: AppSettings, store: EventStore, producer: EventProducer) {
        self.settings = settings
        self.store = store
        self.producer = producer
        super.init()
        wakeManager.delegate = self
    }

    // MARK: Session lifecycle

    func start() {
        guard phase == .idle else { return }
        let status = wakeManager.authorizationStatus
        if status == .notDetermined { wakeManager.requestWhenInUseAuthorization() }
        if status == .denied || status == .restricted {
            lastError = LocationError.denied.errorDescription
            return
        }

        currentSessionId = UUID()   // fresh streamSessionId per session (PRD §4.1)
        sessionFixCount = 0
        lastError = nil
        lastEmitted = nil
        lowSpeedSince = nil
        phase = .streaming

        backgroundSession = CLBackgroundActivitySession()
        wakeManager.allowsBackgroundLocationUpdates = true
        wakeManager.showsBackgroundLocationIndicator = true

        startLiveUpdates()
        startFlushTimer()
    }

    func stop() {
        guard phase != .idle else { return }
        updatesTask?.cancel()
        updatesTask = nil
        flushTimerTask?.cancel()
        flushTimerTask = nil
        stopCampMonitoring()
        backgroundSession?.invalidate()
        backgroundSession = nil
        wakeManager.allowsBackgroundLocationUpdates = false
        phase = .idle
        Task { await flush() }
    }

    /// Piggyback flush when any non-stream event is captured (PRD §4.3).
    func flushOnCapture() async {
        guard policy.shouldFlush(trigger: .otherEventCaptured,
                                 bufferedCount: buffer.count,
                                 oldestBufferedAt: oldestBufferedAt) else { return }
        await flush()
    }

    // MARK: Live updates

    private func startLiveUpdates() {
        let configuration = settings.locationProfile.liveConfiguration
        updatesTask?.cancel()
        updatesTask = Task { [weak self] in
            do {
                for try await update in CLLocationUpdate.liveUpdates(configuration) {
                    guard let self, self.phase == .streaming, !Task.isCancelled else { break }
                    guard let fix = update.location else { continue }
                    self.handle(fix)
                }
            } catch {
                self?.lastError = error.localizedDescription
            }
        }
    }

    private func handle(_ fix: CLLocation) {
        updateCampDwell(with: fix)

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
                                 streamSessionId: currentSessionId)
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
    }

    // MARK: CLLocationManagerDelegate (camp wake)

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        // A significant location change while camped means we're moving again.
        if phase == .camped { resumeFromCamp() }
    }

    func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        // Significant-change wake errors are non-fatal; motion wake still runs.
    }
}
