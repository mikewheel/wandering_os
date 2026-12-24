import CoreLocation
import SwiftUI
import XCTest
@testable import BasicEventProducer

/// An imported workout on screen: the row, the event's screen, the edit sheet
/// and the delete question that any capture has.
@MainActor
final class WorkoutScreenTests: XCTestCase {
    private var host: ScreenHost!
    private var trip: TripRecord!
    private var ride: WorkoutSample!

    private let summary = "Ride · 55 min · 18.4 km"

    /// A ride of the trip under way, imported and accepted by the server.
    override func setUp() async throws {
        host = try ScreenHost()
        let start = Date(timeIntervalSinceNow: -7_200)
        trip = host.fixture.trips.startTrip(named: "Kyoto", publishWhileLive: true, at: start)
        ride = WorkoutSample(uuid: UUID(), activity: .ride, start: start + 600, end: start + 4_200, activeSeconds: 3_300,
                             distanceMeters: 18_400, indoor: false, sourceProductType: "Watch7,1")
        host.health.batches = [.success(WorkoutBatch(samples: [ride], anchor: nil))]
        await host.workouts.setEnabled(true)
    }

    override func tearDown() async throws { host.close() }

    private var workout: Event? { host.fixture.allEvents.first { $0.type == .workout } }

    func testItGoesOutWithoutAFileAndIsListedWithWhatItWas() async throws {
        XCTAssertEqual(host.server.requests.count, 1)
        let request = try XCTUnwrap(host.server.requests.first)
        XCTAssertTrue(request.contains(#""type":"workout""#))
        XCTAssertFalse(request.contains(#"name="attachment""#))

        try await host.show(OutboxView(openSections: [trip.id.uuidString]))
        let isListed = await host.says(summary)
        XCTAssertTrue(isListed)
        XCTAssertTrue(host.spoken.contains { $0.label.contains("Workout") && $0.label.contains("Sent") })
    }

    func testItsScreenAndItsEditSheetHoldWhatTheOwnerChangedOnTheWebsite() async throws {
        let workout = try XCTUnwrap(workout)
        let moved = Date(timeIntervalSince1970: (ride.start.timeIntervalSince1970 + 900).rounded())
        host.events.answers = [.success(.found(OwnerEvent(
            eventId: workout.wireID, text: "Along the river", createdAt: moved,
            place: .at(latitude: 35.0116, longitude: 135.768), deleted: false)))]
        try await host.show(NavigationStack { EventDetailView(event: workout) })
        let isShown = await host.says("Along the river")
        XCTAssertTrue(isShown)

        let edit = IndexPath(item: 0, section: host.rowCounts.count - 1)
        try await host.scroll(to: edit)   // below the map
        let canBeEdited = await host.says("Edit text")
        XCTAssertTrue(canBeEdited)
        try await host.press(row: edit)
        await host.settle(10) { host.pickedTime == moved }
        XCTAssertEqual(host.enteredText, "Along the river")
        XCTAssertEqual(host.pickedTime, moved)
        let hasAPlace = await host.says("35.0116")
        XCTAssertTrue(hasAPlace)
    }

    func testTheWorkoutStatusSaysThatItsRouteWaitsForTheServer() async throws {
        let workout = try XCTUnwrap(workout)
        host.health.routes[ride.uuid] = [CLLocation(coordinate: .init(latitude: 35, longitude: 135), altitude: 30,
                                                    horizontalAccuracy: 5, verticalAccuracy: 5, timestamp: ride.start + 60)]
        await host.workouts.setRoutesEnabled(true)   // the server does not answer

        try await host.show(NavigationStack { List { WorkoutSettingsSection() } })
        let isToCome = await host.says("1 route still to come")
        XCTAssertTrue(isToCome)
        var saysWhy: Bool { host.spoken.contains { $0.label.contains(WorkoutSettingsSection.unansweredNotice) } }
        XCTAssertTrue(saysWhy)

        host.events.answers = [.success(.found(OwnerEvent(eventId: workout.wireID, text: workout.text,
                                                          createdAt: workout.createdAt, place: .nowhere, deleted: false)))]
        try await host.press(row: IndexPath(item: 2, section: 0))   // Import now
        let isRead = await host.says("Added 1 route point")
        XCTAssertTrue(isRead)
        XCTAssertFalse(saysWhy)
    }

    func testItCanBeDeletedEverywhere() async throws {
        let workout = try XCTUnwrap(workout)
        let id = workout.wireID
        try await host.show(NavigationStack { EventDetailView(event: workout) })
        await host.settle { !host.rowCounts.isEmpty }
        try await host.press(row: IndexPath(item: 1, section: host.rowCounts.count - 1))
        try await host.answer("Delete this event?", with: "Delete everywhere")

        await host.settle(10) { host.server.requests.count == 2 }
        XCTAssertNil(self.workout)
        let deletion = try XCTUnwrap(host.server.requests.last)
        XCTAssertTrue(deletion.contains(#""type":"event_delete""#))
        XCTAssertTrue(deletion.contains(id))
    }
}
