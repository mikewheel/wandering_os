import CoreLocation
import SwiftUI
import XCTest
@testable import BasicEventProducer

/// Every capture screen, left open while its trip is deleted on another
/// device: what it saves then stays with that trip, and so on the phone.
@MainActor
final class LateCaptureScreenTests: XCTestCase {
    private var host: ScreenHost!
    private var trip: TripRecord!

    private var store: EventStore { host.fixture.store }

    override func setUp() async throws {
        host = try ScreenHost()
        trip = host.fixture.trips.startTrip(named: "Kyoto", publishWhileLive: true)
        // A fix in hand, so that "Include Location" does not wait for one.
        host.location.latest = CLLocation(latitude: 35, longitude: 135)
    }

    override func tearDown() async throws {
        host.close()
        store.delete(host.fixture.allEvents)   // and their files
    }

    // MARK: Helpers

    private func show(_ screen: some View) async throws {
        try await host.show(NavigationStack { screen })
    }

    private func deleteTrip() { host.fixture.trips.markDeleted(trip.id) }

    /// Deletes the trip once the screen has something to send, then sends it.
    private func deleteTripAndSend() async throws {
        try await host.barButton("Send")
        deleteTrip()
        try await host.pressBarButton("Send")
    }

    /// Checks the one event the screen saved.
    private func assertKept(_ type: EventType, file: StaticString = #filePath, line: UInt = #line) async throws {
        await host.settle(10) { !host.fixture.allEvents.isEmpty }
        await host.producer.flushPending()
        XCTAssertEqual(host.fixture.allEvents.count, 1, file: file, line: line)
        let event = try XCTUnwrap(host.fixture.allEvents.first, "nothing was saved", file: file, line: line)
        XCTAssertEqual(event.type, type, file: file, line: line)
        XCTAssertEqual(event.tripId, trip.id, file: file, line: line)
        XCTAssertEqual(event.status, .pending, file: file, line: line)
        XCTAssertEqual(host.server.requests.count, 0, file: file, line: line)
    }

    // MARK: Screens

    func testANote() async throws {
        try await show(NoteComposerView())
        try await host.type("Typed as the trip went")
        try await deleteTripAndSend()
        try await assertKept(.note)
    }

    func testAPhoto() async throws {
        let photo = UIGraphicsImageRenderer(size: CGSize(width: 40, height: 30)).image { context in
            UIColor.systemTeal.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 40, height: 30))
        }
        try await show(MediaCaptureView(photo: photo))
        try await deleteTripAndSend()
        try await assertKept(.photo)
    }

    func testAVoiceNote() async throws {
        let silence = Silence()
        let memos = UnsentMemos.temporary()
        defer { try? FileManager.default.removeItem(at: memos.directory) }
        let recorder = AudioRecorder(microphone: silence.microphone, memos: memos)
        try await show(AudioCaptureView(recorder: recorder))
        try await host.press(row: IndexPath(item: 0, section: 0))
        await host.settle(10) { recorder.isRecording }
        try Data("audio".utf8).write(to: try XCTUnwrap(silence.recorders.last).url)
        recorder.stop()
        try await deleteTripAndSend()
        try await assertKept(.audio)
    }

    func testABluetoothCapture() async throws {
        let bluetooth = BluetoothService()
        bluetooth.connectedName = "Thermometer"
        bluetooth.capturedByteCount = 4
        let send = IndexPath(item: 0, section: 2)
        try await show(BluetoothCaptureView(bluetooth: bluetooth))
        try await host.form(withRow: send)
        deleteTrip()
        try await host.press(row: send)
        try await assertKept(.bluetooth)
    }

    func testASensorSnapshot() async throws {
        try await show(SensorSnapshotView())
        try await host.press(row: IndexPath(item: 0, section: 0))
        try await deleteTripAndSend()
        try await assertKept(.sensorSnapshot)
    }

    func testAPromptToAModel() async throws {
        try await show(LLMChatView())
        try await host.type("Where to eat?")
        try await deleteTripAndSend()
        try await assertKept(.llm)
    }

    /// The trip is deleted while the screen waits for the fix.
    func testALocation() async throws {
        try await show(LocationCaptureView())
        try await host.press(row: IndexPath(item: 0, section: 0))
        await host.settle(10) { host.location.hasPendingOneShot }
        deleteTrip()
        host.location.locationManager(CLLocationManager(),
                                      didUpdateLocations: [CLLocation(latitude: 35, longitude: 135)])
        try await assertKept(.location)
    }
}
