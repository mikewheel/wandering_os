import CoreLocation
import Foundation

/// The points of a workout's route that join its trip as `location_stream`
/// fixes (PRD §4.12), and what each fix carries.
///
/// A point is kept when it passes every filter, in this order:
/// 1. **Trip span.** The trip at the point's time is the workout's trip.
/// 2. **Pause.** That trip was not paused at the point's time, by its record
///    or by its pause and resume markers on the phone.
/// 3. **Privacy zones.** The position is valid, and the zone filter read at
///    import time keeps it, as it would keep a fix the phone took there.
/// 4. **Overlap.** No fix the phone took lies within 60 s of it, so two
///    tracks do not interleave on the map. Fixes no longer on the phone
///    count through the stretches `EventStore.removedPhoneTrack` keeps of
///    them, so a route does not redraw a stretch the owner deleted.
/// 5. **Thinning.** It lies at least 50 m from the point kept before it. A
///    route then keeps at most 300 points, spread evenly along it.
struct WorkoutRoutePlan {
    static let overlapWindow: TimeInterval = 60
    static let minSpacingMeters: CLLocationDistance = 50
    static let maxPoints = 300

    /// One fix to store, oldest first.
    struct Fix: Equatable {
        /// Derived from the workout and the point's time, so reading the route
        /// again gives the same fix.
        let id: UUID
        /// The point's timestamp.
        let createdAt: Date
        /// What a fix the phone took carries, plus `source`.
        let metadata: [String: JSONValue]
        /// In the zone the workout was recorded in.
        let tzOffsetMin: Int
    }

    /// The stream session the route's fixes share, so the Outbox shows them
    /// as one route.
    let sessionId: UUID
    let fixes: [Fix]

    /// `zones` is the filter at import time, `phoneFixTimes` are the times
    /// of the phone's own fixes around the route, `markedPauses` are the
    /// pauses the trip's markers on the phone record, and `removedPhoneTrack`
    /// holds the stretches of the phone's track whose fixes have left the
    /// phone (`EventStore.removedPhoneTrack`).
    @MainActor
    init(route: [CLLocation], of sample: WorkoutSample, tripId: UUID, trips: TripManager,
         zones: ZoneFilter, phoneFixTimes: [Date], markedPauses: [DateInterval] = [],
         removedPhoneTrack: [DateInterval] = [], phoneTimeZone: TimeZone = .current) {
        let phoneTimes = phoneFixTimes.sorted()
        let candidates = route
            .sorted { $0.timestamp < $1.timestamp }
            .filter { point in
                guard let trip = trips.trip(on: point.timestamp), trip.id == tripId,
                      !trip.wasPaused(at: point.timestamp, marked: markedPauses),
                      Self.hasValidPosition(point),
                      !zones.excludes(lat: point.coordinate.latitude, lon: point.coordinate.longitude)
                else { return false }
                return !Self.contains(phoneTimes, near: point.timestamp)
                    && !removedPhoneTrack.contains { Self.overlaps($0, point.timestamp) }
            }

        let timeZone = WorkoutEnvelope.timeZone(of: sample, phoneTimeZone: phoneTimeZone)
        sessionId = WorkoutIdentity.routeSessionId(forWorkout: sample.uuid)
        fixes = Self.thinned(candidates).map { point in
            var metadata = LocationService.metadata(for: point)
            metadata["source"] = .string(WorkoutEnvelope.source)
            return Fix(id: WorkoutIdentity.fixId(forWorkout: sample.uuid, at: point.timestamp),
                       createdAt: point.timestamp, metadata: metadata,
                       tzOffsetMin: EnvelopeBuilder.tzOffsetMinutes(at: point.timestamp, in: timeZone))
        }
    }

    /// A position the zone check can trust. When in doubt, drop.
    private static func hasValidPosition(_ point: CLLocation) -> Bool {
        point.horizontalAccuracy >= 0 && CLLocationCoordinate2DIsValid(point.coordinate)
    }

    /// True when a time in `sorted` lies within `overlapWindow` of `date`.
    private static func contains(_ sorted: [Date], near date: Date) -> Bool {
        let earliest = date.addingTimeInterval(-overlapWindow)
        var low = 0, high = sorted.count
        while low < high {
            let middle = (low + high) / 2
            if sorted[middle] < earliest { low = middle + 1 } else { high = middle }
        }
        return low < sorted.count && sorted[low] <= date.addingTimeInterval(overlapWindow)
    }

    /// True when `date` lies within `overlapWindow` of `stretch`.
    private static func overlaps(_ stretch: DateInterval, _ date: Date) -> Bool {
        date >= stretch.start.addingTimeInterval(-overlapWindow)
            && date <= stretch.end.addingTimeInterval(overlapWindow)
    }

    /// Points at least `minSpacingMeters` apart, then at most `maxPoints` of
    /// them, the first and the last included.
    private static func thinned(_ points: [CLLocation]) -> [CLLocation] {
        var spaced: [CLLocation] = []
        for point in points {
            if let last = spaced.last, point.distance(from: last) < minSpacingMeters { continue }
            spaced.append(point)
        }
        guard spaced.count > maxPoints else { return spaced }
        return (0..<maxPoints).map { spaced[$0 * (spaced.count - 1) / (maxPoints - 1)] }
    }
}
