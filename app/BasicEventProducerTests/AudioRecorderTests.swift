import AVFoundation
import XCTest
@testable import BasicEventProducer

/// Voice notes stop by themselves at 30 minutes, about 14 MB at the measured
/// 62 kbit/s, and the recorder shows the limit beside its clock.
@MainActor
final class AudioRecorderTests: XCTestCase {
    func testVoiceNotesStopAtThirtyMinutes() throws {
        let url = URL.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).m4a")
        defer { try? FileManager.default.removeItem(at: url) }
        let recorder = try RecorderSpy(url: url, settings: [AVFormatIDKey: Int(kAudioFormatMPEG4AAC)])
        XCTAssertTrue(AudioRecorder.begin(recorder))
        XCTAssertEqual(recorder.requestedDuration, 30 * 60)
    }

    func testTheClockShowsTheLimit() {
        XCTAssertEqual(AudioRecorder.clock(42.7), "00:42")
        XCTAssertEqual(AudioRecorder.clockWithLimit(42.7), "00:42 / 30:00")
        XCTAssertEqual(AudioRecorder.clockWithLimit(1_800), "30:00 / 30:00")
    }

    /// The screen drops its recorder when it closes, also during a recording.
    func testTheClockStopsWithItsRecorder() async throws {
        var recorder: AudioRecorder? = AudioRecorder()
        recorder?.startTimer()
        let clock = try XCTUnwrap(recorder?.timer)
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertTrue(clock.isValid, "it runs as long as its recorder is there")

        recorder = nil
        let end = Date() + 5
        while clock.isValid, Date() < end { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertFalse(clock.isValid, "it goes on for as long as the app runs")
    }

    func testARecordingThatRanToTheLimitSaysSo() {
        let recorder = AudioRecorder()
        recorder.recordedDuration = 1_799.8
        XCTAssertTrue(recorder.reachedLimit)
        recorder.recordedDuration = 600
        XCTAssertFalse(recorder.reachedLimit)
    }
}

/// Records how it was asked to record, and records nothing.
private final class RecorderSpy: AVAudioRecorder, @unchecked Sendable {
    /// Infinite for a recording without a limit.
    private(set) var requestedDuration: TimeInterval?

    override func record() -> Bool {
        requestedDuration = .infinity
        return true
    }

    override func record(forDuration duration: TimeInterval) -> Bool {
        requestedDuration = duration
        return true
    }
}
