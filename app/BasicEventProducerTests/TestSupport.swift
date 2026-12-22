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
        store = EventStore(context: container.mainContext, settings: settings, trips: trips, defaults: defaults)
    }

    var allEvents: [Event] { store.events(matching: [.pending, .sending, .sent, .failed]) }

    /// An event in the state it has after an upload attempt.
    func attempted(_ type: EventType, text: String? = nil, status: EventStatus = .sent) -> Event {
        let event = store.create(type: type, text: text)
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
