import Foundation
import Observation

/// Learns from `GET /v1/events/{eventId}` what the owner did to an event on
/// the website, and applies it to the copy on the phone. The event's screen
/// asks when it opens, and again when the server accepts an edit of the event
/// while the screen is open, because an edit made on the website meanwhile can
/// be the newer one. `WorkoutImporter` asks about a workout before it reads
/// the workout's route.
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
    /// answer could not be had. That the server cannot tell about the event yet
    /// is no failure.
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

    /// Whether an event made on this phone was deleted since: on the website,
    /// with its trip, or from the phone before the server had it. Nil when the
    /// answer could not be had. An event never sent is on this phone only, so
    /// nothing is asked about it. A sent one takes the answer, as on its screen
    /// (`check`). One whose upload is unconfirmed, or that has left the phone,
    /// is asked about by its id alone.
    func wasDeleted(_ id: UUID, ofTrip tripId: UUID) async -> Bool? {
        if let event = store.event(withId: id) {
            guard event.mayHaveReachedServer else { return false }
            if event.status == .sent {
                // An event removed during the question did not take the answer.
                guard await check(event), event.isStored else { return nil }
                return event.deletedOnWebsite || store.trips.deletedMark(of: tripId) == .confirmed
            }
        }
        switch try? await client.state(of: id) {
        case .found(let answer)?: return answer.deleted
        case .notArchived?: return false
        // One that is still on the phone goes out again.
        case .unknown?: return store.event(withId: id) == nil
        case .tripDeleted?:
            tripState.tripDeleted(tripId)
            return true
        case nil: return nil
        }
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
            case .notArchived, .unknown: break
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
