import Foundation
import SwiftData
import XCTest
@testable import BasicEventProducer

/// An in-memory event store with its own settings and trips.
@MainActor
struct StoreFixture {
    let defaults: UserDefaults
    let settings: AppSettings
    let trips: TripManager
    let store: EventStore
    private let container: ModelContainer

    init() throws {
        defaults = UserDefaults(suiteName: "StoreFixture-\(UUID().uuidString)")!
        settings = AppSettings(defaults: defaults)
        trips = TripManager(defaults: defaults)
        container = try ModelContainer(for: Event.self,
                                       configurations: ModelConfiguration(isStoredInMemoryOnly: true))
        store = EventStore(context: container.mainContext, settings: settings, trips: trips)
    }

    /// The same phone after a relaunch: what was saved is kept, and the store
    /// runs its launch steps as the app does.
    init(relaunching earlier: StoreFixture) {
        defaults = earlier.defaults
        settings = AppSettings(defaults: defaults)
        trips = TripManager(defaults: defaults)
        container = earlier.container
        store = EventStore(context: ModelContext(container), settings: settings, trips: trips)
        store.resetInterruptedSends()
        store.removeDeliveredRevisions()
    }

    var allEvents: [Event] { store.events(matching: [.pending, .sending, .sent, .failed]) }

    /// An event of the active trip, or of `trip`, in the state it has after
    /// an upload attempt.
    func attempted(_ type: EventType, text: String? = nil, status: EventStatus = .sent,
                   in trip: TripRecord? = nil) -> Event {
        let event = store.create(type: type, text: text, trip: trip.map { .fixed($0.id) } ?? .active)
        event.status = status
        event.lastAttemptAt = Date()
        store.save()
        return event
    }
}

extension HTTPURLResponse {
    static func stub(_ status: Int, url: URL = URL(string: "https://example.test")!) -> HTTPURLResponse {
        HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!
    }
}
