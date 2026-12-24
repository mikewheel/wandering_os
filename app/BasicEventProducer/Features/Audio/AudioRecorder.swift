import Foundation
import AVFoundation
import Observation

/// Records a voice memo of up to `maximumDuration` to an AAC `.m4a` file that
/// can be sent all at once.
@MainActor
@Observable
final class AudioRecorder: NSObject, AVAudioRecorderDelegate {
    var isRecording = false
    var elapsed: TimeInterval = 0
    var recordedURL: URL?
    var recordedDuration: TimeInterval = 0
    var lastError: String?

    @ObservationIgnored private var recorder: AVAudioRecorder?
    @ObservationIgnored private(set) var timer: Timer?

    func requestPermission() async -> Bool {
        await withCheckedContinuation { continuation in
            AVAudioApplication.requestRecordPermission { granted in
                continuation.resume(returning: granted)
            }
        }
    }

    func start() async {
        guard await requestPermission() else {
            lastError = "Microphone access denied. Enable it in Settings."
            return
        }
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker])
            try session.setActive(true)

            let url = URL.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".m4a")
            let settings: [String: Any] = [
                AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
                AVSampleRateKey: 44_100.0,
                AVNumberOfChannelsKey: 1,
                AVEncoderAudioQualityKey: AVAudioQuality.high.rawValue,
            ]
            let recorder = try AVAudioRecorder(url: url, settings: settings)
            recorder.delegate = self
            recorder.isMeteringEnabled = true
            guard Self.begin(recorder) else {
                lastError = "Couldn't start recording."
                try? session.setActive(false, options: .notifyOthersOnDeactivation)
                return
            }

            self.recorder = recorder
            recordedURL = nil
            recordedDuration = 0
            elapsed = 0
            isRecording = true
            lastError = nil
            startTimer()
        } catch {
            lastError = error.localizedDescription
            recorder = nil
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }

    func stop() {
        if let recorder, recorder.isRecording { elapsed = recorder.currentTime }
        recorder?.stop()
    }

    func reset() {
        recordedURL = nil
        recordedDuration = 0
        elapsed = 0
    }

    /// Moves `elapsed` along during a recording. The screen can close
    /// meanwhile, and the recording ends with it. The run loop keeps the timer,
    /// which then ends itself and lets other apps' sound come back.
    func startTimer() {
        timer?.invalidate()
        let timer = Timer(timeInterval: 0.2, repeats: true) { [weak self] timer in
            guard self != nil else {
                timer.invalidate()
                try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
                return
            }
            Task { @MainActor in
                guard let self, let recorder = self.recorder, recorder.isRecording else { return }
                self.elapsed = recorder.currentTime
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }

    nonisolated func audioRecorderDidFinishRecording(_ recorder: AVAudioRecorder, successfully flag: Bool) {
        let url = recorder.url
        Task { @MainActor in
            self.timer?.invalidate()
            self.timer = nil
            self.isRecording = false
            if flag {
                self.recordedURL = url
                self.recordedDuration = self.elapsed
            } else {
                self.lastError = "Recording failed to finalize."
            }
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }

    nonisolated func audioRecorderEncodeErrorDidOccur(_ recorder: AVAudioRecorder, error: Error?) {
        let message = error?.localizedDescription
        Task { @MainActor in
            self.timer?.invalidate()
            self.timer = nil
            self.isRecording = false
            self.lastError = message ?? "Audio encoding error."
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }
}

extension AudioRecorder {
    /// Recording stops by itself here: about 14 MB at the measured 62 kbit/s,
    /// sent through an upload link like any file over 4 MB.
    nonisolated static let maximumDuration: TimeInterval = 30 * 60

    /// Starts `recorder` for `maximumDuration` at most.
    static func begin(_ recorder: AVAudioRecorder) -> Bool {
        recorder.record(forDuration: maximumDuration)
    }

    /// "07:05" for 425 s.
    nonisolated static func clock(_ interval: TimeInterval) -> String {
        let total = Int(interval)
        return String(format: "%02d:%02d", total / 60, total % 60)
    }

    /// "07:05 / 30:00": the time recorded beside the limit.
    nonisolated static func clockWithLimit(_ interval: TimeInterval) -> String {
        "\(clock(interval)) / \(clock(maximumDuration))"
    }

    /// The last recording ran until the recorder stopped it. The clock updates
    /// five times a second, so the recorded time can fall short by a fraction.
    var reachedLimit: Bool { recordedDuration >= Self.maximumDuration - 1 }
}
