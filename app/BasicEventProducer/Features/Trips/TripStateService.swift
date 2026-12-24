import Foundation
import Observation

/// Learns from `GET /v1/trips/{tripId}` what the owner did to a trip on the
/// website, and applies it on the phone. It asks about the active trip when
/// the app becomes active, when a launch starts tracking again, when the
/// network returns during tracking, when the Blog tab opens and on the tab's
/// pull to refresh, and about past trips when the Outbox or the Inbox opens.
///
/// - **Released** (PRD §9.3): an answer with `holdReleasedAt` releases an
///   active trip held until its end, so the Blog tab opens the trip's page and
///   the badge reads LIVE. `withheld` alone decides nothing: a held trip that
///   the owner also hid reads `hidden` and is still held.
/// - **Renamed:** the trip and its `trip_start` take the server's name, unless
///   a rename made on this phone still waits.
/// - **Deleted** (HTTP 410, PRD §3.2): the trip is marked deleted, and the
///   producer sends none of its unsent events. An active trip also stops
///   recording as an end on this phone stops it, without `trip_end` or a
///   summary, and the owner is told once.
///
/// Any other answer, a failure or no network changes nothing.
@MainActor
@Observable
final class TripStateService {
    /// The screens that ask about past trips when they open.
    enum Screen { case outbox, inbox }

    /// Names of active trips deleted on another device that the owner has not
    /// been told about yet, oldest first. Kept across launches.
    private(set) var unannouncedDeletions: [String]

    @ObservationIgnored private let trips: TripManager
    @ObservationIgnored private let store: EventStore
    @ObservationIgnored private let client: any TripStateFetching
    @ObservationIgnored private let tracking: any TripTracking
    @ObservationIgnored private let producer: EventProducer
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let now: () -> Date
    /// The check of the active trip under way, which a second caller waits for.
    @ObservationIgnored private var activeCheck: Task<Void, Never>?
    /// Past trips that each screen has an answer about since launch, or waits
    /// for one.
    @ObservationIgnored private var askedPastTrips: [Screen: Set<UUID>] = [:]

    init(trips: TripManager, store: EventStore, client: any TripStateFetching, tracking: any TripTracking,
         producer: EventProducer, defaults: UserDefaults = .standard, now: @escaping () -> Date = Date.init) {
        self.trips = trips
        self.store = store
        self.client = client
        self.tracking = tracking
        self.producer = producer
        self.defaults = defaults
        self.now = now
        unannouncedDeletions = defaults.stringArray(forKey: Key.unannounced) ?? []
    }

    /// Asks about the active trip, if there is one.
    func checkActiveTrip() async {
        if let activeCheck { return await activeCheck.value }
        guard let trip = trips.activeTrip else { return }
        let task = Task {
            defer { activeCheck = nil }
            try? await check(trip.id)
        }
        activeCheck = task
        await task.value
    }

    /// Asks about the active trip while tracking records it. The app calls it
    /// when the network returns, because the question of a launch in the
    /// background may have failed and no screen repeats it.
    func checkTrackedTrip() async {
        guard tracking.isStreaming else { return }
        await checkActiveTrip()
    }

    /// Asks about each of these trips, except the active trip and trips
    /// already known to be deleted, and applies the answers. The Outbox calls
    /// it with the trips its events name, and the Inbox with those of its
    /// replies. A screen asks about a trip until it has had one answer since
    /// launch. The other screen's answer does not count, because the trip can
    /// have been deleted since. The first question that gets no answer at all
    /// ends the round, since the rest would wait for their timeouts too.
    func checkPastTrips(_ tripIds: Set<UUID>, for screen: Screen) async {
        let unasked = tripIds.subtracting(askedPastTrips[screen, default: []])
            .filter { $0 != trips.activeTrip?.id && !trips.isDeleted($0) }
            .sorted { $0.uuidString < $1.uuidString }
        guard !unasked.isEmpty else { return }
        askedPastTrips[screen, default: []].formUnion(unasked)
        // A task of its own, so that leaving the screen does not cancel the requests.
        await Task {
            for (index, tripId) in unasked.enumerated() {
                do {
                    try await check(tripId)
                } catch TripStateError.http, TripStateError.badResponse {
                    askedPastTrips[screen]?.remove(tripId)
                } catch {
                    askedPastTrips[screen]?.subtract(unasked[index...])
                    break
                }
            }
        }.value
    }

    /// The owner has seen the oldest notice.
    func acknowledgeDeletion() {
        guard !unannouncedDeletions.isEmpty else { return }
        unannouncedDeletions.removeFirst()
        defaults.set(unannouncedDeletions, forKey: Key.unannounced)
    }

    /// Asks about one trip and applies the answer. Throws when nothing was learned.
    private func check(_ tripId: UUID) async throws {
        let renames = store.acceptedRenames(of: tripId)
        switch try await client.state(of: tripId) {
        case .found(let trip):
            if let releasedAt = trip.holdReleasedAt { trips.releaseHold(of: tripId, at: releasedAt) }
            // An answer can be from before a rename accepted while it was on its way.
            if let name = trip.name, name != trip.tripId, store.acceptedRenames(of: tripId) == renames {
                store.serverAnswered(name: name, ofTrip: tripId)
            }
        case .deleted:
            tripDeleted(tripId)
        case .unknown:
            break
        }
    }

    /// Marks the trip deleted and stops sending its events, as an answer about
    /// one of its events does too (`EventStateService`). If it is still the
    /// active trip, it ends and tracking stops; a trip that ended on this phone
    /// while the answer was on its way is only marked.
    func tripDeleted(_ tripId: UUID) {
        let ended = trips.markDeleted(tripId, at: now())
        producer.stopSending(tripID: tripId)
        guard let ended else { return }
        // The fixes tracking still holds go to the producer, which keeps them.
        tracking.stop()
        unannouncedDeletions.append(ended.name)
        defaults.set(unannouncedDeletions, forKey: Key.unannounced)
    }

    private enum Key {
        static let unannounced = "tripState.unannouncedDeletions"
    }
}
