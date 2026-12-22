import XCTest
@testable import BasicEventProducer

/// The ids a workout's events get. The vectors are pinned in
/// services/shared/test/ids.test.ts too, so the app and the server agree.
final class WorkoutIdentityTests: XCTestCase {
    private let workout = UUID(uuidString: "7f3a9c1e-2b4d-4f6a-9c1e-2b4d4f6a9c1e")!

    func testTheServersGoldenVector() {
        XCTAssertEqual(WorkoutIdentity.uuid(fromSHA256Of: "wandering-os").uuidString.lowercased(),
                       "78b1f89e-e9d8-81fe-b37e-1a561e6c4e02")
    }

    func testTheWorkoutEventId() {
        XCTAssertEqual(WorkoutIdentity.eventId(forWorkout: workout).uuidString.lowercased(),
                       "99562b2c-918f-8728-9fba-32a6a0747d05")
    }

    func testTheIdHashesTheLowercaseUUID() {
        let upper = UUID(uuidString: "7F3A9C1E-2B4D-4F6A-9C1E-2B4D4F6A9C1E")!
        XCTAssertEqual(WorkoutIdentity.eventId(forWorkout: upper), WorkoutIdentity.eventId(forWorkout: workout))
        XCTAssertEqual(WorkoutIdentity.eventId(forWorkout: workout),
                       WorkoutIdentity.uuid(fromSHA256Of: "wos.workout.v1:7f3a9c1e-2b4d-4f6a-9c1e-2b4d4f6a9c1e"))
    }

    func testTheRouteSessionAndFixIds() throws {
        XCTAssertEqual(WorkoutIdentity.routeSessionId(forWorkout: workout).uuidString.lowercased(),
                       "d3af6d44-4dcf-89e3-a613-956093655dfc")
        let at = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-07-04T13:50:00Z"))
        XCTAssertEqual(WorkoutIdentity.fixId(forWorkout: workout, at: at).uuidString.lowercased(),
                       "49baaff3-9dcf-8c97-b3f0-6c246bd84295")
        XCTAssertEqual(WorkoutIdentity.fixId(forWorkout: workout, at: at.addingTimeInterval(0.0004)),
                       WorkoutIdentity.fixId(forWorkout: workout, at: at), "times round to the millisecond")
        XCTAssertNotEqual(WorkoutIdentity.fixId(forWorkout: workout, at: at.addingTimeInterval(0.001)),
                          WorkoutIdentity.fixId(forWorkout: workout, at: at))
    }

    func testIdsAreVersion8WithTheRFCVariant() {
        let ids = [WorkoutIdentity.eventId(forWorkout: workout),
                   WorkoutIdentity.routeSessionId(forWorkout: workout),
                   WorkoutIdentity.fixId(forWorkout: workout, at: Date(timeIntervalSince1970: 0)),
                   WorkoutIdentity.uuid(fromSHA256Of: "anything")]
        for id in ids {
            let text = Array(id.uuidString.lowercased())
            XCTAssertEqual(text[14], "8", "version nibble of \(id)")
            XCTAssertTrue("89ab".contains(text[19]), "variant bits of \(id)")
        }
    }
}
