import XCTest
@testable import BasicEventProducer

/// Voice notes stop by themselves at 30 minutes, about 14 MB at the measured
/// 62 kbit/s, and the recorder shows the limit beside its clock.
@MainActor
final class AudioRecorderTests: XCTestCase {
    func testVoiceNotesStopAtThirtyMinutes() {
        XCTAssertEqual(AudioRecorder.maximumDuration, 30 * 60)
    }

    func testTheClockShowsTheLimit() {
        XCTAssertEqual(AudioRecorder.clock(42.7), "00:42")
        XCTAssertEqual(AudioRecorder.clockWithLimit(42.7), "00:42 / 30:00")
        XCTAssertEqual(AudioRecorder.clockWithLimit(1_800), "30:00 / 30:00")
    }

    func testARecordingThatRanToTheLimitSaysSo() {
        let recorder = AudioRecorder()
        recorder.recordedDuration = 1_799.8
        XCTAssertTrue(recorder.reachedLimit)
        recorder.recordedDuration = 600
        XCTAssertFalse(recorder.reachedLimit)
    }
}
