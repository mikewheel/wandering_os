import HealthKit
import XCTest
@testable import BasicEventProducer

/// The HealthKit side that runs without a health store: what a workout read
/// becomes, the anchor kept between reads, the errors the importer acts on
/// and the data types the app asks to read.
final class HealthKitWorkoutSampleTests: XCTestCase {
    /// HealthKit makes workouts with `HKWorkoutBuilder`, which needs a health
    /// store; the initializer it replaced builds one in memory.
    @available(*, deprecated)
    func testAWorkoutBecomesASample() {
        let start = Date(timeIntervalSince1970: 1_783_173_000)
        let ride = HKWorkout(activityType: .cycling, start: start, end: start.addingTimeInterval(3_600),
                             duration: 3_310, totalEnergyBurned: nil,
                             totalDistance: HKQuantity(unit: .meter(), doubleValue: 18_400),
                             metadata: [HKMetadataKeyIndoorWorkout: false,
                                        HKMetadataKeyTimeZone: "America/Los_Angeles"])

        let sample = WorkoutSample(ride)

        XCTAssertEqual(sample.uuid, ride.uuid)
        XCTAssertEqual(sample.activity, .ride)
        XCTAssertEqual(sample.start, start)
        XCTAssertEqual(sample.end, start.addingTimeInterval(3_600))
        XCTAssertEqual(sample.activeSeconds, 3_310)
        XCTAssertEqual(sample.distanceMeters, 18_400)
        XCTAssertEqual(sample.indoor, false)
        XCTAssertEqual(sample.timeZoneIdentifier, "America/Los_Angeles")
        XCTAssertEqual(WorkoutEnvelope(sample).text, "Ride · 55 min · 18.4 km")
    }

    @available(*, deprecated)
    func testAWorkoutWithoutDistanceOrMetadataLeavesThemOut() {
        let start = Date(timeIntervalSince1970: 1_783_173_000)
        let yoga = HKWorkout(activityType: .yoga, start: start, end: start.addingTimeInterval(1_800))

        let sample = WorkoutSample(yoga)

        XCTAssertEqual(sample.activity, .yoga)
        XCTAssertNil(sample.distanceMeters)
        XCTAssertNil(sample.indoor)
        XCTAssertNil(sample.timeZoneIdentifier)
    }

    /// HealthKit notes the device as it saves a workout. Its own setter, which
    /// KVC finds, does so here, with a source that needs no health store.
    @available(*, deprecated)
    func testASampleNamesTheDeviceThatRecordedTheWorkout() throws {
        let start = Date(timeIntervalSince1970: 1_783_173_000)
        let ride = HKWorkout(activityType: .cycling, start: start, end: start.addingTimeInterval(3_600))
        XCTAssertNil(WorkoutSample(ride).sourceProductType)

        let anySource = NSSelectorFromString("_blePeripheralSource")
        XCTAssertTrue(HKSource.responds(to: anySource))
        let source = try XCTUnwrap(HKSource.perform(anySource)?.takeUnretainedValue() as? HKSource)
        let system = OperatingSystemVersion(majorVersion: 26, minorVersion: 5, patchVersion: 0)
        ride.setValue(HKSourceRevision(source: source, version: "26.5", productType: "Watch7,1",
                                       operatingSystemVersion: system), forKey: "sourceRevision")
        XCTAssertEqual(WorkoutSample(ride).sourceProductType, "Watch7,1")
    }

    func testAnAnchorSurvivesArchiving() throws {
        let data = try XCTUnwrap(HealthKitWorkoutSource.archive(HKQueryAnchor(fromValue: 42)))
        let anchor = try XCTUnwrap(HealthKitWorkoutSource.unarchive(data))
        XCTAssertEqual(HealthKitWorkoutSource.archive(anchor), data)
        XCTAssertNil(HealthKitWorkoutSource.unarchive(Data("not an anchor".utf8)))
    }

    func testHealthKitErrorsBecomeTheOnesTheImporterActsOn() {
        let missing = HKError(.errorAuthorizationDenied,
                              userInfo: [NSLocalizedDescriptionKey: "Missing com.apple.developer.healthkit entitlement."])
        XCTAssertEqual(HealthKitWorkoutSource.translate(missing) as? WorkoutSourceError,
                       .accessUnavailable("Missing com.apple.developer.healthkit entitlement."))
        for code in [HKError.Code.errorHealthDataUnavailable, .errorHealthDataRestricted, .errorAuthorizationNotDetermined] {
            guard case .accessUnavailable = HealthKitWorkoutSource.translate(HKError(code)) as? WorkoutSourceError else {
                return XCTFail("\(code) should make Health unavailable")
            }
        }
        XCTAssertEqual(HealthKitWorkoutSource.translate(HKError(.errorDatabaseInaccessible)) as? WorkoutSourceError,
                       .locked)
        XCTAssertEqual(HealthKitWorkoutSource.translate(URLError(.timedOut)) as? URLError, URLError(.timedOut))
    }

    func testTheAppReadsWorkoutsAndTheirRoutesOnly() {
        XCTAssertEqual(HealthKitWorkoutSource.readTypes(includingRoutes: false), [HKObjectType.workoutType()])
        XCTAssertEqual(HealthKitWorkoutSource.readTypes(includingRoutes: true),
                       [HKObjectType.workoutType(), HKSeriesType.workoutRoute()])
    }

    /// The CI build is unsigned and a signed build would show the permission
    /// sheet, so a test that reached the health store would fail or hang.
    func testNoTestUsesTheHealthStore() throws {
        let folder = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        guard let files = try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
        else { throw XCTSkip("The test sources cannot be read from here") }
        let storeType = "HK" + "HealthStore"
        let offenders = try files.filter { $0.pathExtension == "swift" }.filter {
            try String(contentsOf: $0, encoding: .utf8).contains(storeType)
        }
        XCTAssertFalse(files.isEmpty)
        XCTAssertEqual(offenders.map(\.lastPathComponent), [])
    }
}
