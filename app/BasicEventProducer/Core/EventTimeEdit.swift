import Foundation

/// A new time for an event after capture. The edit sheet shows the time in
/// the zone where the event was captured, offers only times the API accepts,
/// and keeps the seconds of the original time.
enum EventTimeEdit {
    /// The time zone of an offset in minutes east of UTC, or the phone's own
    /// for an event stored without one.
    static func zone(offsetMin: Int?) -> TimeZone {
        guard let offsetMin, let zone = TimeZone(secondsFromGMT: offsetMin * 60) else { return .current }
        return zone
    }

    /// "GMT−7", "GMT+5:30" or "GMT".
    static func zoneLabel(offsetMin: Int) -> String {
        guard offsetMin != 0 else { return "GMT" }
        let sign = offsetMin < 0 ? "\u{2212}" : "+"
        let hours = abs(offsetMin) / 60
        let minutes = abs(offsetMin) % 60
        return minutes == 0 ? "GMT\(sign)\(hours)" : "GMT\(sign)\(hours):" + String(format: "%02d", minutes)
    }

    /// The note under the time picker when the event was captured where
    /// clocks showed another time than the phone's do at `date`.
    static func zoneNote(offsetMin: Int?, at date: Date, phone: TimeZone = .current) -> String? {
        guard let offsetMin, phone.secondsFromGMT(for: date) != offsetMin * 60 else { return nil }
        return "Shown in the time zone where this was captured (\(zoneLabel(offsetMin: offsetMin)))."
    }

    /// How far after the trip's start the range begins. The API compares a
    /// new time with the trip's `trip_start`, which is saved a moment after
    /// the trip starts on the phone.
    static let startMargin: TimeInterval = 1

    /// The times the API accepts for an event of `trip`: from the trip's
    /// start to its end, or to `now` while the trip is under way. Outside a
    /// trip, or in a trip the phone does not know, any time up to `now`.
    static func allowedRange(trip: TripRecord?, now: Date) -> ClosedRange<Date> {
        guard let trip else { return Date.distantPast...now }
        let start = trip.startedAt.addingTimeInterval(startMargin)
        return start...max(start, trip.endedAt ?? now)
    }

    /// The time an event moves to when `picked` is chosen. The picker sets
    /// minutes, so the event keeps the seconds of its `original` time, and a
    /// result outside `range` in the trip's first or last minute moves to
    /// that end. A pick in the original minute leaves the time unchanged.
    static func resolved(picked: Date, original: Date, in range: ClosedRange<Date>) -> Date {
        let minute = startOfMinute(picked)
        let originalMinute = startOfMinute(original)
        guard minute != originalMinute else { return original }
        let kept = minute.addingTimeInterval(original.timeIntervalSince(originalMinute))
        return min(max(kept, range.lowerBound), range.upperBound)
    }

    /// The picker's zone is a whole number of minutes from UTC, so a minute
    /// starts at the same instant there as in UTC.
    private static func startOfMinute(_ date: Date) -> Date {
        Date(timeIntervalSince1970: (date.timeIntervalSince1970 / 60).rounded(.down) * 60)
    }
}
