import CoreLocation
import Foundation
import HealthKit

/// Reads workouts and their routes from HealthKit.
///
/// The health store is made on first use, so a build or a test run in which
/// the import stays off never reaches HealthKit. The reads ask for workouts
/// and workout routes only: no heart rate, energy or other health data.
@MainActor
final class HealthKitWorkoutSource: WorkoutSource {
    private lazy var store = HKHealthStore()
    private var observer: HKObserverQuery?

    var isAvailable: Bool { HKHealthStore.isHealthDataAvailable() }

    func requestAccess(includingRoutes: Bool) async throws {
        do {
            try await store.requestAuthorization(toShare: [], read: Self.readTypes(includingRoutes: includingRoutes))
        } catch {
            throw Self.translate(error)
        }
    }

    func workouts(since: Date, anchor: Data?) async throws -> WorkoutBatch {
        let started = HKQuery.predicateForSamples(withStart: since, end: nil, options: .strictStartDate)
        let query = HKAnchoredObjectQueryDescriptor(predicates: [.workout(started)],
                                                    anchor: anchor.flatMap(Self.unarchive))
        do {
            let result = try await query.result(for: store)
            return WorkoutBatch(samples: result.addedSamples.map(WorkoutSample.init),
                                anchor: Self.archive(result.newAnchor))
        } catch {
            throw Self.translate(error)
        }
    }

    func route(ofWorkout workout: UUID) async throws -> [CLLocation]? {
        do {
            let byId = HKQuery.predicateForObject(with: workout)
            let found = try await HKSampleQueryDescriptor(predicates: [.workout(byId)], sortDescriptors: [], limit: 1)
                .result(for: store)
            guard let stored = found.first else { return [] }
            let routes = try await HKAnchoredObjectQueryDescriptor(
                predicates: [.workoutRoute(HKQuery.predicateForObjects(from: stored))], anchor: nil
            ).result(for: store).addedSamples
            guard !routes.isEmpty else { return nil }
            var points: [CLLocation] = []
            for route in routes {
                for try await location in HKWorkoutRouteQueryDescriptor(route).results(for: store) {
                    points.append(location)
                }
            }
            return points
        } catch {
            throw Self.translate(error)
        }
    }

    // MARK: Background delivery

    /// An observer query on workouts, with background delivery: HealthKit
    /// wakes the app for a new workout, also from the background, once the
    /// phone is unlocked. The query has to be running from launch for that.
    /// After three handlers that do not call their completion HealthKit
    /// stops waking the app, so each handler calls it, after `onChange`.
    func observe(_ onChange: @escaping @MainActor @Sendable () async -> Void) {
        guard observer == nil else { return }
        let workouts = HKObjectType.workoutType()
        let query = HKObserverQuery(sampleType: workouts, predicate: nil) { @Sendable _, completion, error in
            guard error == nil else { return completion() }
            Task { @MainActor in
                await onChange()
                completion()
            }
        }
        store.execute(query)
        observer = query
        Task { [store] in
            // The simulator has no background delivery; the query still runs in the foreground.
            try? await store.enableBackgroundDelivery(for: workouts, frequency: .immediate)
        }
    }

    func stopObserving() {
        guard let observer else { return }
        store.stop(observer)
        self.observer = nil
        Task { [store] in try? await store.disableBackgroundDelivery(for: HKObjectType.workoutType()) }
    }

    // MARK: Plain values

    /// Workouts, and workout routes when asked for.
    nonisolated static func readTypes(includingRoutes: Bool) -> Set<HKObjectType> {
        includingRoutes ? [HKObjectType.workoutType(), HKSeriesType.workoutRoute()] : [HKObjectType.workoutType()]
    }

    /// The failures the importer acts on, from HealthKit's codes. A build
    /// without the entitlement fails with `errorAuthorizationDenied`.
    nonisolated static func translate(_ error: Error) -> Error {
        guard let error = error as? HKError else { return error }
        switch error.code {
        case .errorHealthDataUnavailable, .errorHealthDataRestricted,
             .errorAuthorizationDenied, .errorAuthorizationNotDetermined:
            return WorkoutSourceError.accessUnavailable(error.localizedDescription)
        case .errorDatabaseInaccessible:
            return WorkoutSourceError.locked
        default:
            return error
        }
    }

    nonisolated static func archive(_ anchor: HKQueryAnchor) -> Data? {
        try? NSKeyedArchiver.archivedData(withRootObject: anchor, requiringSecureCoding: true)
    }

    nonisolated static func unarchive(_ data: Data) -> HKQueryAnchor? {
        try? NSKeyedUnarchiver.unarchivedObject(ofClass: HKQueryAnchor.self, from: data)
    }
}

extension WorkoutSample {
    /// The workout's plain values. The distance is the first distance
    /// statistic the workout has, else its total distance.
    init(_ workout: HKWorkout) {
        let statistic = Self.distanceTypes.lazy
            .compactMap { workout.statistics(for: HKQuantityType($0))?.sumQuantity() }
            .first
        let distance = statistic ?? workout.totalDistance
        self.init(uuid: workout.uuid,
                  activity: WorkoutActivity(workout.workoutActivityType),
                  start: workout.startDate,
                  end: workout.endDate,
                  activeSeconds: workout.duration,
                  distanceMeters: distance?.doubleValue(for: .meter()),
                  indoor: workout.metadata?[HKMetadataKeyIndoorWorkout] as? Bool,
                  timeZoneIdentifier: workout.metadata?[HKMetadataKeyTimeZone] as? String,
                  sourceProductType: workout.sourceRevision.productType)
    }

    private static let distanceTypes: [HKQuantityTypeIdentifier] = [
        .distanceWalkingRunning, .distanceCycling, .distanceSwimming, .distancePaddleSports, .distanceRowing,
        .distanceDownhillSnowSports, .distanceCrossCountrySkiing, .distanceSkatingSports, .distanceWheelchair,
    ]
}
