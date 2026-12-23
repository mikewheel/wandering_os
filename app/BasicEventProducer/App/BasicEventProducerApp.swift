import SwiftUI
import SwiftData

@main
struct BasicEventProducerApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    private let container: ModelContainer
    @State private var settings: AppSettings
    @State private var trips: TripManager
    @State private var store: EventStore
    @State private var producer: EventProducer
    @State private var location: LocationService
    @State private var streamEngine: LocationStreamEngine
    @State private var zones: PrivacyZoneStore
    @State private var inbox: InboxService
    @State private var liveMode: LiveModeService
    @State private var tripState: TripStateService
    @State private var eventState: EventStateService
    @State private var workouts: WorkoutImporter
    private let connectivity: ConnectivityMonitor

    init() {
        let settings = AppSettings()
        let trips = TripManager()
        let container: ModelContainer
        do {
            container = try ModelContainer(for: Event.self)
        } catch {
            fatalError("Failed to create ModelContainer: \(error)")
        }
        let store = EventStore(context: container.mainContext, settings: settings, trips: trips)
        store.resetInterruptedSends()
        store.removeDeliveredRevisions()
        let connectivity = ConnectivityMonitor()
        let producer = EventProducer(settings: settings, store: store,
                                     network: { connectivity.status })
        // At launch, so uploads that ended while the app was not running report back.
        AttachmentUploader.shared.activate(delegate: producer)
        store.onRemove = { [weak producer] id in producer?.stopUpload(of: id) }
        let zones = PrivacyZoneStore(settings: settings)
        let streamEngine = LocationStreamEngine(settings: settings, store: store,
                                                producer: producer, zones: zones)
        producer.flushBufferedFixes = { [weak streamEngine] in
            await streamEngine?.flushOnCapture()
        }
        producer.bufferedFixIDs = { [weak streamEngine] in streamEngine?.bufferedFixIDs ?? [] }
        producer.keepAwake = { name, work in BackgroundTime.cover(name, work) }
        let tripState = TripStateService(trips: trips, store: store, client: TripStateClient(settings: settings),
                                         tracking: streamEngine, producer: producer)
        connectivity.onImprovement = { [weak producer, weak zones, weak tripState] in
            Task { await producer?.resendDue() }
            Task { await zones?.sync() }
            Task { await tripState?.checkTrackedTrip() }
        }
        let inbox = InboxService(settings: settings, trips: trips, store: store, producer: producer)
        producer.onDelivered = { [weak inbox] in
            inbox?.pollSoon()
        }
        let workouts = WorkoutImporter(settings: settings, trips: trips, store: store, producer: producer,
                                       source: HealthKitWorkoutSource(), zones: zones)
        // HealthKit wakes the app for a new workout only while this runs from launch.
        workouts.startObserving()

        self.container = container
        self.connectivity = connectivity
        _settings = State(initialValue: settings)
        _trips = State(initialValue: trips)
        _store = State(initialValue: store)
        _producer = State(initialValue: producer)
        _location = State(initialValue: LocationService())
        _streamEngine = State(initialValue: streamEngine)
        _zones = State(initialValue: zones)
        _inbox = State(initialValue: inbox)
        _liveMode = State(initialValue: LiveModeService(settings: settings))
        _tripState = State(initialValue: tripState)
        _eventState = State(initialValue: EventStateService(store: store, client: EventStateClient(settings: settings),
                                                            tripState: tripState))
        _workouts = State(initialValue: workouts)

        appDelegate.onLaunch = { streamEngine.restartAfterLaunch(during: trips, asking: tripState) }
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(settings)
                .environment(trips)
                .environment(store)
                .environment(producer)
                .environment(location)
                .environment(streamEngine)
                .environment(zones)
                .environment(inbox)
                .environment(liveMode)
                .environment(tripState)
                .environment(eventState)
                .environment(workouts)
        }
        .modelContainer(container)
    }
}
