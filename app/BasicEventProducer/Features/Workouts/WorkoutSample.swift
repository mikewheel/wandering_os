import Foundation

/// One workout as read from Health, in plain values. `HealthKitWorkoutSource`
/// builds it from an `HKWorkout`; everything after the read works on this.
struct WorkoutSample: Codable, Equatable, Sendable {
    /// The workout's HealthKit UUID, from which its event ids derive.
    let uuid: UUID
    let activity: WorkoutActivity
    let start: Date
    let end: Date
    /// Time spent working out, without pauses.
    let activeSeconds: TimeInterval
    let distanceMeters: Double?
    /// Whether the watch recorded it as an indoor workout; nil when it does not say.
    let indoor: Bool?
    /// The time zone it was recorded in, such as "America/Los_Angeles".
    let timeZoneIdentifier: String?
    /// The model of the device that saved it, such as "Watch7,1"; nil for
    /// some old workouts.
    let sourceProductType: String?

    init(uuid: UUID, activity: WorkoutActivity, start: Date, end: Date, activeSeconds: TimeInterval,
         distanceMeters: Double? = nil, indoor: Bool? = nil, timeZoneIdentifier: String? = nil,
         sourceProductType: String? = nil) {
        self.uuid = uuid
        self.activity = activity
        self.start = start
        self.end = end
        self.activeSeconds = activeSeconds
        self.distanceMeters = distanceMeters
        self.indoor = indoor
        self.timeZoneIdentifier = timeZoneIdentifier
        self.sourceProductType = sourceProductType
    }
}
