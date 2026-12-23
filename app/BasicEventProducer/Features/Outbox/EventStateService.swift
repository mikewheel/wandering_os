import Foundation
import Observation

/// Learns from `GET /v1/events/{eventId}` what the owner did to an event on
/// the website, and applies it to the copy on the phone. The event's screen
/// asks when it opens, and again when the server accepts an edit of the event
/// while the screen is open, because an edit made on the website meanwhile can
/// be the newer one.
///
/// - **Edited or moved:** the event takes the server's text, time and place,
///   with the edits still on their way on top (`EventStore.serverAnswered`).
/// - **Deleted:** the event is marked, takes no more edits, and stays on the
///   phone until the owner removes it.
/// - **Its trip was deleted** (HTTP 410): as in `TripStateService`.
///
/// Any other answer, a failure or no network changes nothing.
@MainActor
@Observable
final class EventStateService {
    @ObservationIgnored private let store: EventStore
    @ObservationIgnored private let client: any EventStateFetching
    @ObservationIgnored private let tripState: TripStateService
    /// The questions under way, by event. A second caller waits for the first one's.
    @ObservationIgnored private var checks: [UUID: Task<Bool, Never>] = [:]

    init(store: EventStore, client: any EventStateFetching, tripState: TripStateService) {
        self.store = store
        self.client = client
        self.tripState = tripState
    }

    /// Asks about the event if the website can have changed it. False when the
    /// answer could not be had. An event the server has not stored yet has
    /// nothing to tell, which is no failure.
    func check(_ event: Event) async -> Bool {
        guard canHaveChanged(event) else { return true }
        let id = event.id
        if let check = checks[id] { return await check.value }
        // A task of its own, so that leaving the screen does not cancel the request.
        let check = Task {
            defer { checks[id] = nil }
            return await ask(about: event)
        }
        checks[id] = check
        return await check.value
    }

    private func ask(about event: Event) async -> Bool {
        let id = event.id
        while true {
            let accepted = store.acceptedEdits[id]
            guard let state = try? await client.state(of: id) else { return false }
            guard canHaveChanged(event) else { return true }
            // The answer can be from before an edit accepted while it was on its way.
            guard store.acceptedEdits[id] == accepted else { continue }
            switch state {
            case .found(let answer): store.serverAnswered(answer, about: event)
            case .tripDeleted: if let tripId = event.tripId { tripState.tripDeleted(tripId) }
            case .unknown: break
            }
            return true
        }
    }

    /// The server has the event, its type can be edited, moved or deleted
    /// there, and neither the event nor its trip is known to be deleted.
    private func canHaveChanged(_ event: Event) -> Bool {
        event.isStored && event.status == .sent && !event.deletedOnWebsite && !store.trips.isDeleted(event.tripId)
            && (event.type.canEditText || event.type.canMove || event.type.canDelete)
    }
}
