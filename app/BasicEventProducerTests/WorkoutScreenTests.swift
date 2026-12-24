import CoreLocation
import SwiftUI
import XCTest
@testable import BasicEventProducer

/// The app in front or in the background, as the test sets it.
@Observable
private final class RunningApp {
    var phase = ScenePhase.background
}

private struct AppScreen: View {
    let app: RunningApp
    var body: some View { RootView().environment(\.scenePhase, app.phase) }
}

/// An imported workout on screen: the row, the event's screen, the edit sheet
/// and the delete question that any capture has. Also the section of the
/// import in Settings, and the import that begins as the app becomes active.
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

    // MARK: The app in front

    func testAWorkoutSavedWhileTheAppWasAwayIsImportedAsItBecomesActive() async throws {
        let fixture = host.fixture
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("inbox-\(UUID().uuidString).json")
        let inbox = InboxService(settings: fixture.settings, trips: fixture.trips, store: fixture.store,
                                 producer: host.producer, defaults: fixture.defaults, file: file)
        let app = RunningApp()
        try await host.show(AppScreen(app: app).environment(inbox)
            .environment(LiveModeService(settings: fixture.settings)))
        XCTAssertEqual(host.health.reads.count, 1, "only the import of the first ride")

        let walk = WorkoutSample(uuid: UUID(), activity: .walk, start: ride.end + 600, end: ride.end + 1_200,
                                 activeSeconds: 600, indoor: false, sourceProductType: "Watch7,1")
        host.health.batches = [.success(WorkoutBatch(samples: [walk], anchor: nil))]
        app.phase = .active
        await host.settle(10) { fixture.allEvents.count == 2 }
        XCTAssertEqual(fixture.allEvents.map(\.createdAt), [ride.start, walk.start])
    }

    // MARK: The section in Settings

    private let importSwitch = "Import Apple Watch workouts"

    func testTheSettingsTabHasTheSectionOfTheImport() async throws {
        host.fixture.settings.produceURLString = ""   // so that the tab asks for no live status
        try await host.show(SettingsView().environment(LiveModeService(settings: host.fixture.settings)))
        var isShown: Bool { host.spoken.contains { $0.label.contains(importSwitch) } }
        for section in host.rowCounts.indices where !isShown {
            try await host.scroll(to: IndexPath(item: 0, section: section))
            await host.settle(0.5) { isShown }
        }
        XCTAssertTrue(isShown)
    }

    func testTheSwitchesTurnTheImportOfWorkoutsAndOfRoutesOnAndOff() async throws {
        let settings = host.fixture.settings
        try await host.show(NavigationStack { List { WorkoutSettingsSection() } })
        try await host.flip(switch: 1)   // Include routes
        await host.settle(10) { settings.importWorkoutRoutes }
        XCTAssertTrue(settings.importWorkoutRoutes)
        XCTAssertEqual(host.health.accessRequests, [false, true])

        try await host.flip(switch: 1)
        await host.settle(10) { !settings.importWorkoutRoutes }
        XCTAssertFalse(settings.importWorkoutRoutes)

        try await host.flip(switch: 0)
        await host.settle(10) { !settings.importWorkouts }
        XCTAssertFalse(settings.importWorkouts)
        XCTAssertFalse(host.health.isObserving)

        try await host.flip(switch: 0)
        await host.settle(10) { settings.importWorkouts }
        XCTAssertTrue(settings.importWorkouts)
        XCTAssertTrue(host.health.isObserving)
    }

    func testWithoutHealthDataTheSwitchCannotBeUsedAndTheSectionSaysWhy() async throws {
        await host.workouts.setEnabled(false)
        host.health.isAvailable = false
        try await host.show(NavigationStack { List { WorkoutSettingsSection() } })
        let saysWhy = await host.says("Health data is not available on this device.")
        XCTAssertTrue(saysWhy)
        XCTAssertEqual(host.spoken.filter { $0.label.contains(importSwitch) }.map(\.isEnabled), [false])
    }

    func testTheWorkoutStatusSaysThatItsRouteWaitsForTheServer() async throws {
        let workout = try XCTUnwrap(workout)
        let point = CLLocation(coordinate: .init(latitude: 35, longitude: 135), altitude: 30, horizontalAccuracy: 5,
                               verticalAccuracy: 5, timestamp: ride.start + 60)
        host.health.routes[ride.uuid] = [point]
        await host.workouts.setRoutesEnabled(true)   // the server does not answer

        try await host.show(NavigationStack { List { WorkoutSettingsSection() } })
        let isToCome = await host.says("1 route still to come")
        XCTAssertTrue(isToCome)
        var saysWhy: Bool { host.spoken.contains { $0.label.contains(WorkoutSettingsSection.unansweredNotice) } }
        XCTAssertTrue(saysWhy)

        host.events.answers = [.success(.found(OwnerEvent(
            eventId: workout.wireID, text: workout.text, createdAt: workout.createdAt, place: .nowhere, deleted: false)))]
        try await host.press(row: IndexPath(item: 2, section: 0))   // Import now
        let isRead = await host.says("Added 1 route point")
        XCTAssertTrue(isRead)
        XCTAssertFalse(saysWhy)
    }
}
