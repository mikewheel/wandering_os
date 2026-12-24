import AVFoundation
import XCTest
@testable import BasicEventProducer

/// A microphone that records nothing.
final class Silence: @unchecked Sendable {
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
final class RecorderSpy: AVAudioRecorder, @unchecked Sendable {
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
