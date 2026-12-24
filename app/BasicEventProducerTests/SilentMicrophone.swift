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

    /// Makes its file, as the phone's recorder does. That fails without the folder.
    override func record(forDuration duration: TimeInterval) -> Bool {
        requestedDuration = duration
        isRunning = FileManager.default.createFile(atPath: url.path, contents: nil) && starts
        return isRunning
    }

    override func stop() {
        isRunning = false
        isClosed = true
    }
}

extension UnsentMemos {
    /// A folder that no other test and no real memo uses.
    static func temporary() -> UnsentMemos {
        UnsentMemos(directory: .temporaryDirectory.appending(path: "UnsentMemos-\(UUID().uuidString)"))
    }

    /// The names of the files in it.
    var files: [String] {
        ((try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? []).sorted()
    }
}

/// Writes silence as a recording that was closed. `whileOpen` runs before
/// that, when the file is still what an app that ends leaves behind.
func writeSilence(_ seconds: Double, to url: URL, whileOpen: () throws -> Void = {}) throws {
    let file = try AVAudioFile(forWriting: url, settings: [AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
                                                           AVSampleRateKey: 44_100.0, AVNumberOfChannelsKey: 1])
    let frames = AVAudioFrameCount(seconds * 44_100)
    let silence = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: frames))
    silence.frameLength = frames
    try file.write(from: silence)
    try whileOpen()
}
