import Foundation
import Observation

/// Learns from the server when the owner releases the active trip's hold from
/// the website (PRD §9.3). While the active trip is held, it asks
/// `GET /v1/trips/{tripId}` when the Blog tab opens and on its pull to refresh.
///
/// An answer with `holdReleasedAt` releases the trip, so the Blog tab opens the
/// trip's page and the badge reads LIVE. `withheld` alone decides nothing: a
/// held trip that the owner also hid reads `hidden` and is still held. Any
/// other answer, or none, changes nothing.
@MainActor
@Observable
final class TripStateService {
    @ObservationIgnored private let trips: TripManager
    @ObservationIgnored private let client: any TripStateFetching
    /// The check of the active trip under way, which a second caller waits for.
    @ObservationIgnored private var activeCheck: Task<Void, Never>?

    init(trips: TripManager, client: any TripStateFetching) {
        self.trips = trips
        self.client = client
    }

    /// Asks about the active trip while it is held.
    func checkActiveTrip() async {
        if let activeCheck { return await activeCheck.value }
        guard let trip = trips.activeTrip, trip.isHeld else { return }
        let task = Task {
            defer { activeCheck = nil }
            await check(trip.id)
        }
        activeCheck = task
        await task.value
    }

    private func check(_ tripId: UUID) async {
        guard case .found(let trip)? = try? await client.state(of: tripId),
              let releasedAt = trip.holdReleasedAt else { return }
        trips.releaseHold(of: tripId, at: releasedAt)
    }
}
