import SwiftUI
import SwiftData

@main
struct BasicEventProducerApp: App {
    private let container: ModelContainer
    @State private var settings: AppSettings
    @State private var trips: TripManager
    @State private var store: EventStore
    @State private var producer: EventProducer
    @State private var location: LocationService
    @State private var inbox: InboxService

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
        let producer = EventProducer(settings: settings, store: store)

        self.container = container
        _settings = State(initialValue: settings)
        _trips = State(initialValue: trips)
        _store = State(initialValue: store)
        _producer = State(initialValue: producer)
        _location = State(initialValue: LocationService())
        _inbox = State(initialValue: InboxService(settings: settings))
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(settings)
                .environment(trips)
                .environment(store)
                .environment(producer)
                .environment(location)
                .environment(inbox)
        }
        .modelContainer(container)
    }
}
