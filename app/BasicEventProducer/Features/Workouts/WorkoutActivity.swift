import HealthKit

/// The kind of a workout: the raw value is `meta.activityType` on the wire,
/// and the label starts the event's text.
enum WorkoutActivity: String, CaseIterable, Codable, Sendable {
    case walk, run, hike, ride, swim, paddle, row, sail, surf, ski, snowboard, skate, climb, golf, yoga, strength, other

    var label: String {
        switch self {
        case .walk: return "Walk"
        case .run: return "Run"
        case .hike: return "Hike"
        case .ride: return "Ride"
        case .swim: return "Swim"
        case .paddle: return "Paddle"
        case .row: return "Row"
        case .sail: return "Sail"
        case .surf: return "Surf"
        case .ski: return "Ski"
        case .snowboard: return "Snowboard"
        case .skate: return "Skate"
        case .climb: return "Climb"
        case .golf: return "Golf"
        case .yoga: return "Yoga"
        case .strength: return "Strength"
        case .other: return "Workout"
        }
    }
}

extension WorkoutActivity {
    /// HealthKit has over 80 activity types. Those a trip is likely to see get
    /// a kind of their own, and the rest, including types added later, are `other`.
    init(_ type: HKWorkoutActivityType) {
        switch type {
        case .walking: self = .walk
        case .running: self = .run
        case .hiking: self = .hike
        case .cycling, .handCycling: self = .ride
        case .swimming: self = .swim
        case .paddleSports: self = .paddle
        case .rowing: self = .row
        case .sailing: self = .sail
        case .surfingSports: self = .surf
        case .downhillSkiing, .crossCountrySkiing, .snowSports: self = .ski
        case .snowboarding: self = .snowboard
        case .skatingSports: self = .skate
        case .climbing: self = .climb
        case .golf: self = .golf
        case .yoga: self = .yoga
        case .traditionalStrengthTraining, .functionalStrengthTraining, .coreTraining: self = .strength
        default: self = .other
        }
    }
}
