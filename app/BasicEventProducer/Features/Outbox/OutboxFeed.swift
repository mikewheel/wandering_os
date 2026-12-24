import Combine
import Foundation
import Observation
import SwiftData

/// Keeps what the Outbox lists up to date with the events on the phone.
///
/// A reading goes through every event, and tracking saves one every few
/// seconds. So the events are read only while the Outbox is on screen, with a
/// rest after each reading, and once when it comes on screen. A save that
/// removed an event is read at once in any case: the rows hold the events, and
/// the properties of a removed one cannot be read.
@MainActor
@Observable
final class OutboxFeed {
    /// Nil until the Outbox is on screen for the first time.
    private(set) var listing: OutboxListing?

    /// How many times the events were read.
    @ObservationIgnored private(set) var readings = 0
    @ObservationIgnored private let shortestRest: Duration
    @ObservationIgnored private var store: EventStore?
    @ObservationIgnored private var saves: AnyCancellable?
    @ObservationIgnored private var isOnScreen = false
    /// Something may have changed since the last reading.
    @ObservationIgnored private var isBehind = true
    /// `EventStore.removals` at the last reading.
    @ObservationIgnored private var knownRemovals = 0
    /// Runs until a save may be read again.
    @ObservationIgnored private var rest: Task<Void, Never>?

    init(shortestRest: Duration = .milliseconds(500)) { self.shortestRest = shortestRest }

    /// Follows the store's events for as long as the Outbox is on screen.
    func follow(_ store: EventStore, isOnScreen: Bool) {
        if self.store !== store {
            self.store = store
            saves = NotificationCenter.default.publisher(for: ModelContext.didSave, object: store.context)
                .sink { [weak self] _ in MainActor.assumeIsolated { self?.saved() } }
        }
        self.isOnScreen = isOnScreen
        if isOnScreen, isBehind { read() }
    }

    /// A trip was marked deleted, or its deletion was discarded or refused.
    func deletedTripsChanged() {
        isBehind = true
        if isOnScreen { read() }
    }

    private func saved() {
        isBehind = true
        if listing != nil, store?.removals != knownRemovals {
            read()
        } else if isOnScreen, rest == nil {
            read()
        }
    }

    private func read() {
        guard let store else { return }
        let start = ContinuousClock.now
        listing = OutboxListing(events: store.newestFirst(), deletedTrips: store.trips.deletedTripIDs)
        readings += 1
        isBehind = false
        knownRemovals = store.removals

        // Four times as long as the reading took, so that a full phone stays usable meanwhile.
        let pause = max(shortestRest, (ContinuousClock.now - start) * 4)
        rest?.cancel()
        rest = Task { [weak self] in
            try? await Task.sleep(for: pause)
            guard !Task.isCancelled, let self else { return }
            self.rest = nil
            if self.isOnScreen, self.isBehind { self.read() }
        }
    }
}
