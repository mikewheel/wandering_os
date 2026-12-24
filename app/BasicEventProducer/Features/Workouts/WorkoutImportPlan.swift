import Foundation

/// What happens to one workout read from Health: it joins the trip it
/// started in, or it stays on the phone.
///
/// The trip is the one `TripManager.trip(on:)` gives for the workout's
/// start, the rule library photos follow: the active trip from its start,
/// paused or not, otherwise the past trip whose span holds the start. A
/// workout that started before its trip would become the trip's first event,
/// so it is skipped like one outside every trip. A trip marked deleted takes
/// no workout either. Skipped workouts are not stored, so nothing about them
/// leaves the phone.
enum WorkoutImportPlan: Equatable {
    case add(to: TripRecord)
    case skip(SkipReason)

    enum SkipReason: CaseIterable, Equatable {
        /// A phone app saved it, not an Apple Watch.
        case notFromWatch
        /// It started before the import was switched on.
        case beforeImportStart
        /// It was recorded, in full or in part, while the import was switched
        /// off during a trip.
        case whileImportOff
        /// Its event is on the phone already.
        case alreadyStored
        /// It started outside every trip, or in one that is marked deleted.
        case outsideTrip
    }

    /// `since` is when the import was switched on, `offPeriods` are the
    /// stretches it was switched off since, each from the moment it went
    /// off to the moment it came back on, and `isStored` says whether an
    /// event id is on the phone. A workout with any moment from its start
    /// to its end in an off stretch is skipped, and its route with it.
    @MainActor
    init(_ sample: WorkoutSample, since: Date, offPeriods: [DateInterval], trips: TripManager,
         isStored: (UUID) -> Bool) {
        if !sample.isFromWatch {
            self = .skip(.notFromWatch)
        } else if sample.start < since {
            self = .skip(.beforeImportStart)
        } else if offPeriods.contains(where: { $0.start <= sample.end && sample.start < $0.end }) {
            self = .skip(.whileImportOff)
        } else if isStored(WorkoutIdentity.eventId(forWorkout: sample.uuid)) {
            self = .skip(.alreadyStored)
        } else if let trip = trips.trip(on: sample.start), !trips.isDeleted(trip.id) {
            self = .add(to: trip)
        } else {
            self = .skip(.outsideTrip)
        }
    }
}

extension WorkoutSample {
    /// True when an Apple Watch saved it, such as "Watch7,1". Workouts that
    /// phone apps write to Health, some of them copies of a watch workout,
    /// are left out.
    var isFromWatch: Bool {
        sourceProductType?.lowercased().hasPrefix("watch") ?? false
    }
}
