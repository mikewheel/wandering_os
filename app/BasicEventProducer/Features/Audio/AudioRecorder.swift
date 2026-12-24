import Foundation
import AVFoundation
import Combine
import Observation

/// Records a voice memo of up to `maximumDuration` to an AAC `.m4a` file that
/// can be sent all at once. The recording goes on while the phone is locked,
/// through the `audio` background mode. A phone call or an alarm ends it, and
/// what was recorded until then is kept.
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
    @ObservationIgnored private var interruptions: AnyCancellable?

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
            guard begin(recorder) else {
                lastError = "Couldn't start recording."
                try? session.setActive(false, options: .notifyOthersOnDeactivation)
                return
            }
        } catch {
            lastError = error.localizedDescription
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }

    /// Starts `recorder` for `maximumDuration` at most.
    func begin(_ recorder: AVAudioRecorder) -> Bool {
        guard recorder.record(forDuration: Self.maximumDuration) else { return false }
        self.recorder = recorder
        recordedURL = nil
        recordedDuration = 0
        elapsed = 0
        isRecording = true
        lastError = nil
        startTimer()
        interruptions = NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)
            .filter { $0.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
                == AVAudioSession.InterruptionType.began.rawValue }
            .sink { [weak self] _ in MainActor.assumeIsolated { self?.stop() } }
        return true
    }

    /// Ends the recording and keeps it. After an interruption the delegate
    /// hears nothing of the end.
    func stop() {
        guard let recorder else { return }
        if recorder.isRecording { elapsed = recorder.currentTime }
        recorder.stop()
        ended(recorder.url)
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
        Task { @MainActor in self.ended(url, error: flag ? nil : "Recording failed to finalize.") }
    }

    nonisolated func audioRecorderEncodeErrorDidOccur(_ recorder: AVAudioRecorder, error: Error?) {
        let url = recorder.url
        let message = error?.localizedDescription ?? "Audio encoding error."
        Task { @MainActor in self.ended(url, error: message) }
    }

    /// The delegate reports a stopped recording as well, and by then the next
    /// one can be running.
    private func ended(_ url: URL, error: String? = nil) {
        if recorder?.url == url {
            timer?.invalidate()
            timer = nil
            interruptions = nil
            recorder = nil
            isRecording = false
            recordedURL = url
            recordedDuration = elapsed
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
        if let error, recordedURL == url {
            reset()
            lastError = error
        }
    }
}

extension AudioRecorder {
    /// Recording stops by itself here: about 14 MB at the measured 62 kbit/s,
    /// sent through an upload link like any file over 4 MB.
    nonisolated static let maximumDuration: TimeInterval = 30 * 60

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
