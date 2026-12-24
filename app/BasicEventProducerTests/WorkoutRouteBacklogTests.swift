import XCTest
@testable import BasicEventProducer

/// The list of workouts whose route has not been read yet.
final class WorkoutRouteBacklogTests: XCTestCase {
    private let tripId = UUID()
    private let listedAt = Date(timeIntervalSince1970: 1_000_000)

    private func workout() -> WorkoutSample {
        WorkoutSample(uuid: UUID(), activity: .walk, start: listedAt.addingTimeInterval(-1_800), end: listedAt,
                      activeSeconds: 1_800, indoor: false, timeZoneIdentifier: "Asia/Tokyo",
                      sourceProductType: "Watch7,1")
    }

    func testAWorkoutWaitsUntilItsRouteIsRead() {
        var backlog = WorkoutRouteBacklog()
        let walk = workout()
        backlog.add(walk, tripId: tripId, at: listedAt)
        XCTAssertEqual(backlog.entries, [WorkoutRouteBacklog.Entry(sample: walk, tripId: tripId, addedAt: listedAt)])

        XCTAssertTrue(backlog.contains(walk.uuid))

        backlog.remove(walk.uuid)
        XCTAssertTrue(backlog.entries.isEmpty)
        XCTAssertFalse(backlog.contains(walk.uuid))
    }

    func testRemovingAllEmptiesTheList() {
        var backlog = WorkoutRouteBacklog()
        backlog.add(workout(), tripId: tripId, at: listedAt)
        backlog.add(workout(), tripId: tripId, at: listedAt)
        backlog.removeAll()
        XCTAssertEqual(backlog, WorkoutRouteBacklog())
    }

    func testAWorkoutIsListedOnce() {
        var backlog = WorkoutRouteBacklog()
        let walk = workout()
        backlog.add(walk, tripId: tripId, at: listedAt)
        backlog.add(walk, tripId: tripId, at: listedAt.addingTimeInterval(60))
        XCTAssertEqual(backlog.entries.map(\.addedAt), [listedAt], "the first listing keeps its time")
    }

    func testAWorkoutIsGivenUpAfter24Hours() {
        var backlog = WorkoutRouteBacklog()
        let early = workout(), late = workout()
        backlog.add(early, tripId: tripId, at: listedAt)
        backlog.add(late, tripId: tripId, at: listedAt.addingTimeInterval(3_600))

        backlog.removeExpired(at: listedAt.addingTimeInterval(24 * 3_600))
        XCTAssertEqual(backlog.entries.map(\.sample), [early, late], "24 hours to the second still waits")

        backlog.removeExpired(at: listedAt.addingTimeInterval(24 * 3_600 + 1))
        XCTAssertEqual(backlog.entries.map(\.sample), [late])
    }

    func testOneWorkoutIsGivenUpAlone() {
        var backlog = WorkoutRouteBacklog()
        let first = workout(), second = workout()
        backlog.add(first, tripId: tripId, at: listedAt)
        backlog.add(second, tripId: tripId, at: listedAt)

        backlog.removeExpired(at: listedAt.addingTimeInterval(24 * 3_600), only: first.uuid)
        XCTAssertEqual(backlog.entries.map(\.sample), [first, second], "it waits like any other")

        backlog.removeExpired(at: listedAt.addingTimeInterval(24 * 3_600 + 1), only: first.uuid)
        XCTAssertEqual(backlog.entries.map(\.sample), [second])
    }

    func testTheBacklogSurvivesARelaunch() throws {
        let suiteName = "WorkoutRouteBacklogTests-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }
        XCTAssertEqual(WorkoutRouteBacklog.load(from: defaults), WorkoutRouteBacklog())

        var backlog = WorkoutRouteBacklog()
        backlog.add(workout(), tripId: tripId, at: listedAt)
        backlog.save(to: defaults)
        XCTAssertEqual(WorkoutRouteBacklog.load(from: defaults), backlog)

        backlog.removeExpired(at: .distantFuture)
        backlog.save(to: defaults)
        XCTAssertEqual(WorkoutRouteBacklog.load(from: defaults), WorkoutRouteBacklog())
    }
}
