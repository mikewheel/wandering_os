import Foundation

/// The fields of a workout's `workout` event: the text a trip page shows,
/// the metadata and the timezone offset.
///
/// The event carries no coordinates: the page places the card by the fix
/// nearest in time, which has already passed the privacy zones. It carries no
/// health metrics either, because the app reads none.
struct WorkoutEnvelope: Equatable {
    /// `meta.source` of a workout and of its route's fixes.
    static let source = "apple_watch"
    /// Every key the metadata can have. The server stores `activityType` and
    /// `durationMin` on the graph node, and the archive keeps the rest.
    static let metadataKeys: Set<String> = ["activityType", "durationMin", "distanceM", "endedAt", "indoor", "source"]

    /// Such as "Ride · 55 min · 18.4 km".
    let text: String
    let metadata: [String: JSONValue]
    /// At the workout's start, in the zone it was recorded in.
    let tzOffsetMin: Int

    init(_ sample: WorkoutSample, phoneTimeZone: TimeZone = .current) {
        let minutes = Self.minutes(sample.activeSeconds)
        var parts = [sample.activity.label, Self.durationText(minutes: minutes)]
        var metadata: [String: JSONValue] = [
            "activityType": .string(sample.activity.rawValue),
            "durationMin": .int(minutes),
            "endedAt": .string(Formatters.iso(sample.end)),
            "source": .string(Self.source),
        ]
        if let meters = sample.distanceMeters, meters.isFinite, meters >= 0.5 {
            metadata["distanceM"] = .int(Int(meters.rounded()))
            if let distance = Self.distanceText(meters: meters) { parts.append(distance) }
        }
        if let indoor = sample.indoor { metadata["indoor"] = .bool(indoor) }
        text = parts.joined(separator: " · ")
        self.metadata = metadata
        tzOffsetMin = EnvelopeBuilder.tzOffsetMinutes(at: sample.start,
                                                      in: Self.timeZone(of: sample, phoneTimeZone: phoneTimeZone))
    }

    /// The zone the workout was recorded in, else the phone's.
    static func timeZone(of sample: WorkoutSample, phoneTimeZone: TimeZone = .current) -> TimeZone {
        sample.timeZoneIdentifier.flatMap(TimeZone.init(identifier:)) ?? phoneTimeZone
    }

    /// Whole minutes, at least one.
    static func minutes(_ seconds: TimeInterval) -> Int {
        max(1, Int((seconds / 60).rounded()))
    }

    /// "55 min" under an hour, "1 h 12 min" or "2 h" from an hour on.
    static func durationText(minutes: Int) -> String {
        guard minutes >= 60 else { return "\(minutes) min" }
        let rest = minutes % 60
        return rest == 0 ? "\(minutes / 60) h" : "\(minutes / 60) h \(rest) min"
    }

    /// Kilometers to one decimal, as the trip page's statistics show them;
    /// nil under 0.1 km.
    static func distanceText(meters: Double) -> String? {
        let tenths = (meters / 100).rounded()
        guard tenths >= 1 else { return nil }
        return String(format: "%.1f km", tenths / 10)
    }
}
