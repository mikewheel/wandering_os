import HealthKit
import XCTest
@testable import BasicEventProducer

/// HealthKit's activity types as the token on the wire and the label in the text.
final class WorkoutActivityTests: XCTestCase {
    func testTheMappingTable() {
        let table: [(HKWorkoutActivityType, WorkoutActivity)] = [
            (.walking, .walk),
            (.running, .run),
            (.hiking, .hike),
            (.cycling, .ride), (.handCycling, .ride),
            (.swimming, .swim),
            (.paddleSports, .paddle),
            (.rowing, .row),
            (.sailing, .sail),
            (.surfingSports, .surf),
            (.downhillSkiing, .ski), (.crossCountrySkiing, .ski), (.snowSports, .ski),
            (.snowboarding, .snowboard),
            (.skatingSports, .skate),
            (.climbing, .climb),
            (.golf, .golf),
            (.yoga, .yoga),
            (.traditionalStrengthTraining, .strength), (.functionalStrengthTraining, .strength),
            (.coreTraining, .strength),
            (.tennis, .other), (.elliptical, .other), (.other, .other),
        ]
        for (type, activity) in table {
            XCTAssertEqual(WorkoutActivity(type), activity, "HKWorkoutActivityType \(type.rawValue)")
        }
    }

    func testAnUnknownTypeIsOther() {
        XCTAssertEqual(WorkoutActivity(HKWorkoutActivityType(rawValue: 9_999)!), .other)
    }

    func testTokensAndLabels() {
        XCTAssertEqual(WorkoutActivity.allCases.map(\.rawValue), [
            "walk", "run", "hike", "ride", "swim", "paddle", "row", "sail", "surf", "ski",
            "snowboard", "skate", "climb", "golf", "yoga", "strength", "other",
        ])
        XCTAssertEqual(WorkoutActivity.ride.label, "Ride")
        XCTAssertEqual(WorkoutActivity.snowboard.label, "Snowboard")
        XCTAssertEqual(WorkoutActivity.other.label, "Workout")
    }
}
