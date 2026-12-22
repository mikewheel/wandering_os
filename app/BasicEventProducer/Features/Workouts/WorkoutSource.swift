import Foundation

/// Where workouts come from: HealthKit in the app (`HealthKitWorkoutSource`),
/// a fake in `WorkoutImporterTests`.
@MainActor
protocol WorkoutSource: AnyObject {
    /// False on a device without Health data, such as some iPads.
    var isAvailable: Bool { get }
    /// Asks to read workouts. Shows the Health sheet for whatever was not
    /// asked before, and returns normally whatever the answer: a refusal shows
    /// only as reads that find nothing.
    func requestAccess() async throws
    /// The workouts Health gained after `anchor`, or all of them when it is
    /// nil, among those that started at or after `since`.
    func workouts(since: Date, anchor: Data?) async throws -> WorkoutBatch
}

/// The result of one read.
struct WorkoutBatch {
    var samples: [WorkoutSample]
    /// Where the next read continues, archived; nil keeps the current one.
    var anchor: Data?
}

/// The read failures the importer acts on. Others pass through as they are.
enum WorkoutSourceError: Error, Equatable {
    /// This build or device cannot read Health at all, as a build without
    /// the HealthKit entitlement cannot. Carries HealthKit's message.
    case accessUnavailable(String)
    /// Health data stays encrypted while the phone is locked.
    case locked
}
