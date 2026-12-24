import CoreLocation
import SwiftUI
import XCTest
@testable import BasicEventProducer

/// A phone that has no room for the file of a capture. The screen stays and
/// says so, and Send works once there is room.
@MainActor
final class FullPhoneTests: XCTestCase {
    private var host: ScreenHost!

    override func setUp() async throws {
        host = try ScreenHost()
        // A fix in hand, so that "Include Location" does not wait for one.
        host.location.latest = CLLocation(latitude: 35, longitude: 135)
    }

    override func tearDown() async throws {
        try setRoom(true)
        host.close()
        host.fixture.store.delete(host.fixture.allEvents)   // and their files
    }

    private func setRoom(_ hasRoom: Bool) throws {
        try FileManager.default.setAttributes([.posixPermissions: hasRoom ? 0o755 : 0o500],
                                              ofItemAtPath: BlobStore.shared.directory.path)
    }

    private func pressSend() async throws { try await host.pressBarButton("Send") }

    /// Sends what the screen holds on a full phone, and again once there is room.
    private func check(_ type: EventType, _ screen: some View, stays: () -> Void = {},
                       send: () async throws -> Void) async throws {
        try await host.show(NavigationStack { screen })
        try setRoom(false)
        try await send()
        let saysSo = await host.says("Not sent: the phone could not store the file.")
        XCTAssertTrue(saysSo)
        XCTAssertEqual(host.fixture.allEvents.count, 0, "it would go out without its file")
        stays()

        try setRoom(true)
        try await send()
        await host.settle(10) { host.fixture.allEvents.first?.status == .sent }
        await host.producer.flushPending()
        XCTAssertEqual(host.fixture.allEvents.map(\.type), [type])
        XCTAssertEqual(host.server.requests.count, 1)
        let filename = try XCTUnwrap(host.fixture.allEvents.first?.blobFilename)
        XCTAssertNotNil(BlobStore.shared.fileSize(of: filename))
    }

    func testAPhoto() async throws {
        let photo = UIGraphicsImageRenderer(size: CGSize(width: 40, height: 30)).image { context in
            UIColor.systemTeal.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 40, height: 30))
        }
        try await check(.photo, MediaCaptureView(photo: photo), send: pressSend)
    }

    func testAVideo() async throws {
        host.fixture.settings.photoUploadOriginal = true   // sent as recorded
        let clip = URL.temporaryDirectory.appending(path: "\(UUID().uuidString).mov")
        defer { try? FileManager.default.removeItem(at: clip) }
        try Data("video".utf8).write(to: clip)
        try await check(.video, MediaCaptureView(video: clip), send: pressSend)
    }

    func testAVoiceMemo() async throws {
        let memos = UnsentMemos.temporary()
        defer { try? FileManager.default.removeItem(at: memos.directory) }
        let memo = memos.newFile()
        try memos.note(MediaOrigin(takenAt: Date(), tzOffsetMin: 0), for: memo)
        try writeSilence(1, to: memo)
        try await check(.audio, AudioCaptureView(recorder: AudioRecorder(memos: memos)),
                        stays: { XCTAssertEqual(memos.files.count, 2, "the recording and its note") },
                        send: pressSend)
        XCTAssertEqual(memos.files, [])
    }

    func testABluetoothCapture() async throws {
        let bluetooth = BluetoothService()
        bluetooth.connectedName = "Thermometer"
        bluetooth.capturedByteCount = 4
        try await check(.bluetooth, BluetoothCaptureView(bluetooth: bluetooth),
                        stays: { XCTAssertEqual(bluetooth.capturedByteCount, 4) },
                        send: { try await self.host.press(row: IndexPath(item: 0, section: 2)) })
    }
}
