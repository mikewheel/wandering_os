import Foundation
import SwiftData

/// Where a `trip_delete` queued on this phone stands. It decides what happens
/// to the trip here:
///
/// - **unsent** or **unanswered:** the trip is marked deleted. Its other
///   events stay on the phone, and none of them is sent.
/// - **accepted:** the trip's events have left the phone, and the mark stays.
/// - **refused:** the trip is back as it was. Deleting it takes a new question.
enum TripDeletionState: Equatable {
    /// No attempt can have reached the server, so the owner can discard it.
    case unsent
    /// On its way, or an attempt ended without an answer that rules out its
    /// arrival. A trip the server deleted cannot come back, so this deletion
    /// stays until the server answers.
    case unanswered
    case refused
    case accepted
}

extension Event {
    /// Nil for every type but `trip_delete`.
    var tripDeletionState: TripDeletionState? {
        guard type == .tripDelete else { return nil }
        if status == .sent { return .accepted }
        if isRejected { return .refused }
        return mayHaveReachedServer ? .unanswered : .unsent
    }

    /// False for a trip's deletion that the server may have.
    var canBeRemoved: Bool {
        tripDeletionState != .unanswered && tripDeletionState != .accepted
    }
}

/// Why a trip is marked deleted on this phone.
enum TripDeletedMark: Equatable {
    /// Its deletion is queued here and has no final answer. The trip comes
    /// back if the owner discards the deletion or the server refuses it, and
    /// what was queued for its events meanwhile then goes out.
    case waiting
    /// The server has deleted it, for good.
    case confirmed
}

extension TripManager {
    /// What the Outbox offers for a trip that can be, or could soon be, deleted.
    enum DeletionOffer: Equatable {
        case delete(TripRecord)
        /// The trip is under way.
        case endFirst
    }

    /// Nil for a trip marked deleted, and for one that only events name,
    /// because this phone cannot tell whether that trip has ended.
    func deletionOffer(for tripId: UUID?) -> DeletionOffer? {
        guard let tripId, !isDeleted(tripId), let trip = trip(withId: tripId) else { return nil }
        return trip.endedAt == nil ? .endFirst : .delete(trip)
    }

    /// Nil for a trip that is not marked deleted.
    func deletedMark(of tripId: UUID?) -> TripDeletedMark? {
        guard let tripId, isDeleted(tripId) else { return nil }
        return confirmedDeletions.contains(tripId) ? .confirmed : .waiting
    }

    /// The mark of the event's trip, which keeps the event on this phone. Nil
    /// for the deletion of the trip, the one event that still goes out.
    func deletedMark(for event: Event) -> TripDeletedMark? {
        event.type == .tripDelete ? nil : deletedMark(of: event.tripId)
    }

    /// Whether the event stays on this phone because its trip is marked deleted.
    func keepsHere(_ event: Event) -> Bool { deletedMark(for: event) != nil }

    /// The trip of a capture saved now: the one under way, else the one its
    /// screen opened during, if that trip is marked deleted. The capture then
    /// stays on this phone. With no trip it would be sent, and show among the
    /// strays on the homepage.
    func tripForCapture(openedDuring opened: UUID?) -> UUID? {
        activeTrip?.id ?? (isDeleted(opened) ? opened : nil)
    }
}

extension EventStore {
    /// Queue the `trip_delete` of an ended trip, which marks the trip deleted.
    /// Returns nil, and queues nothing, for any trip that `deletionOffer` does
    /// not offer to delete. Call it only once the owner has confirmed.
    func deleteTrip(_ tripId: UUID) -> Event? {
        guard case .delete(let trip)? = trips.deletionOffer(for: tripId) else { return nil }
        // Only a refused one can be left.
        for earlier in tripDeletions() where earlier.tripId == tripId { remove(earlier) }
        for event in events(ofTrip: tripId) where event.savedAfterTripDeletion { event.savedAfterTripDeletion = false }
        let deletion = insert(type: .tripDelete, createdAt: Date(), text: nil, metadata: nil, trip: .fixed(tripId))
        deletion.revisionSummary = trip.name
        save()
        refreshWaitingDeletions()
        return deletion
    }

    /// Remove a trip's events from this phone, with their files and their
    /// queued edits and deletions, once the server has accepted `deletion`.
    /// Events saved after the owner confirmed stay. The caller saves this
    /// together with the answer, so a relaunch finds both or neither.
    func removeTrip(deletedBy deletion: Event) {
        guard let tripId = deletion.tripId else { return }
        trips.markDeleted(tripId)
        for event in events(ofTrip: tripId) where event.id != deletion.id && !event.savedAfterTripDeletion {
            remove(event)
        }
    }

    /// Records that no attempt to send this deletion can have arrived.
    func markUnsent(_ deletion: Event) {
        deletion.status = .pending
        deletion.lastAttemptAt = nil
        save()
    }

    /// Marks the trips whose deletion has no final answer, and only those.
    /// Runs whenever a `trip_delete` is added, answered or removed.
    func refreshWaitingDeletions() {
        let waiting = tripDeletions().filter { $0.tripDeletionState == .unsent || $0.tripDeletionState == .unanswered }
        trips.waitingDeletions = Set(waiting.compactMap(\.tripId))
    }

    /// Whether the event may go to the server: it stays here while its trip is
    /// marked deleted, and a refused `trip_delete` stays unsent for good.
    func maySend(_ event: Event) -> Bool {
        !trips.keepsHere(event) && event.tripDeletionState != .refused
    }

    /// Every `trip_delete` on this phone, whatever became of it.
    func tripDeletions() -> [Event] {
        let type = EventType.tripDelete.rawValue
        return (try? context.fetch(FetchDescriptor<Event>(predicate: #Predicate { $0.typeRaw == type }))) ?? []
    }

    private func events(ofTrip id: UUID) -> [Event] {
        let tripId: UUID? = id
        return (try? context.fetch(FetchDescriptor<Event>(predicate: #Predicate { $0.tripId == tripId }))) ?? []
    }
}
