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

    /// The same phone after a relaunch: what was saved is kept, and the store
    /// runs its launch steps as the app does.
    init(relaunching earlier: StoreFixture) {
        defaults = earlier.defaults
        settings = AppSettings(defaults: defaults)
        trips = TripManager(defaults: defaults)
        container = earlier.container
        store = EventStore(context: ModelContext(container), settings: settings, trips: trips, defaults: defaults)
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

extension EventStore {
    /// An event of the trip under way. App code names the trip in every call.
    @discardableResult
    func create(id: UUID? = nil, type: EventType, createdAt: Date = Date(), text: String? = nil,
                metadata: [String: JSONValue]? = nil, streamSessionId: UUID? = nil, tzOffsetMin: Int? = nil,
                capturedHere: Bool = true) -> Event {
        create(id: id, type: type, createdAt: createdAt, text: text, metadata: metadata, streamSessionId: streamSessionId,
               tzOffsetMin: tzOffsetMin, trip: .active, capturedHere: capturedHere)
    }

    /// One with a file, for which a test machine has room.
    @discardableResult
    func create(type: EventType, text: String? = nil,
                blob: (data: Data, mimeType: String, fileExtension: String)) -> Event {
        try! create(type: type, text: text, trip: .active, blob: blob)
    }
}

/// The background session of a phone without a network: a request that carries
/// a file waits until it is cancelled or the network returns.
@MainActor
final class HeldUploads {
    private var waiting: [UUID: CheckedContinuation<Void, Error>] = [:]

    /// The events whose files wait.
    var eventIDs: Set<UUID> { Set(waiting.keys) }

    func wait(_ eventID: UUID) async throws {
        try await withCheckedThrowingContinuation { waiting[eventID] = $0 }
    }

    func cancel(_ eventID: UUID) {
        waiting.removeValue(forKey: eventID)?.resume(throwing: URLError(.cancelled))
    }

    func networkReturns() {
        let released = waiting
        waiting = [:]
        for continuation in released.values { continuation.resume() }
    }
}

/// Lets other work on the main actor run until `condition` holds.
@MainActor
func waitUntil(_ what: String, file: StaticString = #filePath, line: UInt = #line, _ condition: () -> Bool) async {
    for _ in 0..<1_000 where !condition() { await Task.yield() }
    XCTAssertTrue(condition(), what, file: file, line: line)
}

extension HTTPURLResponse {
    static func stub(_ status: Int, url: URL = URL(string: "https://example.test")!) -> HTTPURLResponse {
        HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!
    }
}
