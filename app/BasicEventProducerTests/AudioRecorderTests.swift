import AVFoundation
import CoreLocation
import SwiftUI
import XCTest
@testable import BasicEventProducer

/// Voice notes stop by themselves at 30 minutes, about 14 MB at the measured
/// 62 kbit/s, and the recorder shows the limit beside its clock. Until then
/// nothing that was said is lost.
@MainActor
final class AudioRecorderTests: XCTestCase {
    private var silence: Silence!
    private var recorder: AudioRecorder!

    override func setUp() async throws {
        silence = Silence()
        recorder = AudioRecorder(microphone: silence.microphone)
    }

    override func tearDown() async throws { recorder = nil }

    /// Starts a recording that records nothing.
    private func record() async throws -> RecorderSpy {
        await recorder.start()
        XCTAssertTrue(recorder.isRecording)
        return try XCTUnwrap(silence.recorders.last)
    }

    private func post(_ type: AVAudioSession.InterruptionType) {
        NotificationCenter.default.post(name: AVAudioSession.interruptionNotification,
                                        object: AVAudioSession.sharedInstance(),
                                        userInfo: [AVAudioSessionInterruptionTypeKey: type.rawValue])
    }

    // MARK: The limit

    func testVoiceNotesStopAtThirtyMinutes() async throws {
        let spy = try await record()
        XCTAssertEqual(spy.requestedDuration, 30 * 60)
    }

    func testTheClockShowsTheLimit() {
        XCTAssertEqual(AudioRecorder.clock(42.7), "00:42")
        XCTAssertEqual(AudioRecorder.clockWithLimit(42.7), "00:42 / 30:00")
        XCTAssertEqual(AudioRecorder.clockWithLimit(1_800), "30:00 / 30:00")
    }

    func testARecordingThatRanToTheLimitSaysSo() {
        recorder.recordedDuration = 1_799.8
        XCTAssertTrue(recorder.reachedLimit)
        XCTAssertEqual(recorder.summary, "Recorded 29:59, stopped at the limit")
        recorder.recordedDuration = 600
        XCTAssertFalse(recorder.reachedLimit)
        XCTAssertEqual(recorder.summary, "Recorded 10:00")
    }

    // MARK: What a recording needs of the phone

    /// Without `audio` iOS ends the recording when the screen locks. Without
    /// one of the texts it ends the app as it asks for the permission.
    func testTheAppMayUseWhatItsCapturesNeed() {
        let modes = Bundle.main.object(forInfoDictionaryKey: "UIBackgroundModes") as? [String] ?? []
        XCTAssertEqual(Set(modes), ["audio", "location", "bluetooth-central"])
        for resource in ["Microphone", "SpeechRecognition", "Camera", "Motion", "LocationWhenInUse",
                         "LocationAlwaysAndWhenInUse", "BluetoothAlways"] {
            XCTAssertNotNil(Bundle.main.object(forInfoDictionaryKey: "NS\(resource)UsageDescription"), resource)
        }
    }

    func testAMicrophoneThatIsNotAllowed() async throws {
        silence.isAllowed = false
        await recorder.start()
        XCTAssertFalse(recorder.isRecording)
        XCTAssertEqual(recorder.lastError, "Microphone access denied. Enable it in Settings.")
        XCTAssertEqual(silence.openings, 0)
    }

    /// The last memo stays, and other apps' sound comes back.
    func testARecordingThatDoesNotStart() async throws {
        let last = try await record()
        recorder.stop()
        for failure in [Silence.Failure.opening, .recorder, .start] {
            silence.failure = failure
            await recorder.start()
            XCTAssertFalse(recorder.isRecording, "\(failure)")
            XCTAssertNotNil(recorder.lastError, "\(failure)")
            XCTAssertEqual(recorder.recordedURL, last.url, "\(failure)")
            XCTAssertFalse(silence.isOpen, "\(failure)")
            recorder.lastError = nil
        }
    }

    func testTheClockRunsDuringARecording() async throws {
        let spy = try await record()
        spy.currentTime = 3.4
        try await wait { recorder.elapsed == 3.4 }
        XCTAssertEqual(recorder.elapsed, 3.4)
        XCTAssertTrue(silence.isOpen)
    }

    // MARK: The end of a recording

    func testAStoppedRecordingCanBeSentAtOnce() async throws {
        let spy = try await record()
        spy.currentTime = 42.6
        recorder.stop()
        XCTAssertFalse(recorder.isRecording)
        XCTAssertEqual(recorder.recordedURL, spy.url)
        XCTAssertEqual(recorder.recordedDuration, 42.6)
        XCTAssertNil(recorder.timer)
        XCTAssertFalse(silence.isOpen)
    }

    /// A phone call or an alarm. The recorder has paused by then, and its
    /// delegate hears nothing.
    func testAnInterruptedRecordingIsKept() async throws {
        let spy = try await record()
        post(.ended)
        XCTAssertTrue(recorder.isRecording, "an interruption that is over")

        recorder.elapsed = 42.4
        spy.isRunning = false
        post(.began)
        XCTAssertFalse(recorder.isRecording)
        XCTAssertTrue(spy.isClosed)
        XCTAssertEqual(recorder.recordedURL, spy.url)
        XCTAssertEqual(recorder.recordedDuration, 42.4)
        XCTAssertEqual(recorder.summary, "Recorded 00:42, ended by a call, an alarm or another app")
        XCTAssertFalse(silence.isOpen)

        _ = try await record()
        recorder.stop()
        XCTAssertEqual(recorder.summary, "Recorded 00:00", "the next one was stopped by hand")
    }

    func testARecordingThatEndsByItselfIsKept() async throws {
        let spy = try await record()
        recorder.elapsed = 1_799.9
        spy.isRunning = false
        spy.delegate?.audioRecorderDidFinishRecording?(spy, successfully: true)
        try await wait { !recorder.isRecording }
        XCTAssertEqual(recorder.recordedURL, spy.url)
        XCTAssertTrue(recorder.reachedLimit)
        XCTAssertFalse(silence.isOpen)
    }

    func testAFileThatCouldNotBeClosedIsNotOffered() async throws {
        let spy = try await record()
        recorder.stop()
        recorder.audioRecorderDidFinishRecording(spy, successfully: false)
        try await wait { recorder.lastError != nil }
        XCTAssertNotNil(recorder.lastError)
        XCTAssertNil(recorder.recordedURL)
    }

    func testAReportAboutTheLastRecordingLeavesTheNextAlone() async throws {
        let first = try await record()
        recorder.stop()
        _ = try await record()
        recorder.audioRecorderDidFinishRecording(first, successfully: true)
        recorder.audioRecorderDidFinishRecording(first, successfully: false)
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertTrue(recorder.isRecording)
        XCTAssertNil(recorder.recordedURL)
        XCTAssertNil(recorder.lastError)
        XCTAssertTrue(silence.isOpen, "the session belongs to the next recording")
    }

    /// Its clock runs on the main run loop, which keeps it.
    func testTheClockStopsWithItsRecorder() async throws {
        _ = try await record()
        let clock = try XCTUnwrap(recorder.timer)
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertTrue(clock.isValid, "it runs as long as its recorder is there")

        recorder = nil
        try await wait { !clock.isValid }
        XCTAssertFalse(clock.isValid, "it goes on for as long as the app runs")
        XCTAssertFalse(silence.isOpen)
    }

    // MARK: The screen

    private let recordButton = IndexPath(item: 0, section: 0)

    /// The Audio screen as the owner opens it from the Capture tab.
    private func open() async throws -> ScreenHost {
        let host = try ScreenHost()
        let recorder = try XCTUnwrap(recorder)
        try await host.show(TabView {
            NavigationStack(path: .constant([0])) {
                Color.clear.navigationDestination(for: Int.self) { _ in AudioCaptureView(recorder: recorder) }
            }
            .tabItem { Label("Capture", systemImage: "plus.circle") }
            Color.clear.tabItem { Label("Outbox", systemImage: "tray.full") }
        })
        await host.settle(10) { host.hasWayBack && host.hasTabBar }
        XCTAssertTrue(host.hasWayBack)
        XCTAssertTrue(host.hasTabBar)
        return host
    }

    /// Presses Record or Stop and waits for what it does.
    private func press(on host: ScreenHost, until done: () -> Bool) async throws {
        try await host.press(row: recordButton)
        await host.settle(10, until: done)
        XCTAssertTrue(done())
    }

    /// The recording is lost with its screen. A tap on the tab in front closes
    /// the screen as the back button does.
    func testTheWaysOutOpenOnceTheRecordingIsStopped() async throws {
        let host = try await open()
        defer { host.close() }

        try await press(on: host) { recorder.isRecording }
        await host.settle(10) { !host.hasWayBack && !host.hasTabBar }
        XCTAssertFalse(host.hasWayBack)
        XCTAssertFalse(host.hasTabBar)

        try await press(on: host) { !recorder.isRecording }
        await host.settle(10) { host.hasWayBack && host.hasTabBar }
        XCTAssertTrue(host.hasWayBack)
        XCTAssertTrue(host.hasTabBar)
        XCTAssertEqual(silence.recorders.count, 1)
    }

    /// A call can end the recording just before the owner reaches for Stop,
    /// and that button says "Record" by then.
    func testANewRecordingAsksBeforeItReplacesTheLast() async throws {
        let host = try await open()
        defer { host.close() }
        try await press(on: host) { recorder.isRecording }
        let first = try XCTUnwrap(silence.recorders.first)
        first.currentTime = 612
        post(.began)
        XCTAssertFalse(recorder.isRecording)

        try await host.press(row: recordButton)
        try await host.dialog("Replace the memo of 10:12?")
        XCTAssertFalse(recorder.isRecording)
        XCTAssertEqual(recorder.recordedURL, first.url)

        try await host.answer("Replace the memo of 10:12?", with: "Record a new one")
        await host.settle(10) { recorder.isRecording }
        XCTAssertTrue(recorder.isRecording)
        XCTAssertEqual(silence.recorders.count, 2)
    }

    /// The screen closes once the memo is sent, which can wait for the place.
    func testNothingIsRecordedWhileAMemoIsSent() async throws {
        let host = try await open()
        defer { host.close() }
        try await press(on: host) { recorder.isRecording }
        try await press(on: host) { !recorder.isRecording }
        let url = try XCTUnwrap(recorder.recordedURL)
        try Data("audio".utf8).write(to: url)

        try await host.pressBarButton("Send")
        await host.settle(10) { host.location.hasPendingOneShot }
        XCTAssertTrue(host.location.hasPendingOneShot)
        await host.settle(10) { !host.hasEnabledBarButton }
        XCTAssertFalse(host.hasEnabledBarButton, "a second tap would send it twice")
        try await host.press(row: recordButton)
        await host.settle { false }
        XCTAssertFalse(recorder.isRecording)
        XCTAssertFalse(host.isAsking, "it would offer to record")

        host.location.locationManager(CLLocationManager(),
                                      didUpdateLocations: [CLLocation(latitude: 35, longitude: 135)])
        await host.settle(10) { host.fixture.allEvents.first?.status == .sent }
        await host.producer.flushPending()
        XCTAssertEqual(host.fixture.allEvents.map(\.type), [.audio])
        XCTAssertEqual(host.server.requests.count, 1)
        host.fixture.store.delete(host.fixture.allEvents)   // and their files
    }

    /// Waits up to five seconds.
    private func wait(until done: () -> Bool) async throws {
        let end = Date() + 5
        while !done(), Date() < end { try await Task.sleep(for: .milliseconds(20)) }
    }
}

/// A microphone that records nothing.
private final class Silence: @unchecked Sendable {
    enum Failure: Error { case opening, recorder, start }

    var isAllowed = true
    var failure: Failure?
    private(set) var recorders: [RecorderSpy] = []
    private(set) var openings = 0
    /// Whether the audio session is held, and other apps are silent.
    private(set) var isOpen = false

    var microphone: Microphone {
        Microphone(
            isAllowed: { self.isAllowed },
            open: {
                self.openings += 1
                self.isOpen = true
                if self.failure == .opening { throw Failure.opening }
            },
            close: { self.isOpen = false },
            recorder: { url in
                if self.failure == .recorder { throw Failure.recorder }
                let spy = try RecorderSpy(url: url, settings: [AVFormatIDKey: Int(kAudioFormatMPEG4AAC)])
                spy.starts = self.failure != .start
                self.recorders.append(spy)
                return spy
            }
        )
    }
}

/// Records how it was asked to record, and records nothing.
private final class RecorderSpy: AVAudioRecorder, @unchecked Sendable {
    var starts = true
    /// Infinite for a recording without a limit.
    private(set) var requestedDuration: TimeInterval?
    private(set) var isClosed = false
    var isRunning = false
    private var time: TimeInterval = 0

    override var isRecording: Bool { isRunning }

    override var currentTime: TimeInterval {
        get { time }
        set { time = newValue }
    }

    override func record() -> Bool { record(forDuration: .infinity) }

    override func record(forDuration duration: TimeInterval) -> Bool {
        requestedDuration = duration
        isRunning = starts
        return starts
    }

    override func stop() {
        isRunning = false
        isClosed = true
    }
}
