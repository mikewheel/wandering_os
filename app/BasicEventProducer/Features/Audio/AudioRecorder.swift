import Foundation
import AVFoundation
import Combine
import Observation
import UIKit

/// Records a voice memo of up to `maximumDuration` to an AAC `.m4a` file that
/// can be sent all at once. The recording goes on while the phone is locked,
/// through the `audio` background mode. A phone call or an alarm ends it, and
/// what was recorded until then is kept. A memo that is neither sent nor
/// discarded waits in `UnsentMemos` for the next visit to the Audio screen.
@MainActor
@Observable
final class AudioRecorder: NSObject, AVAudioRecorderDelegate {
    var isRecording = false
    var elapsed: TimeInterval = 0
    var recordedURL: URL?
    var recordedDuration: TimeInterval = 0
    /// When and where the memo on hand was recorded, if that was on an earlier
    /// visit. One of this visit is saved with the time and place of Send.
    private(set) var origin: MediaOrigin?
    var lastError: String?
    /// A call, an alarm or another app ended the recording.
    private(set) var wasInterrupted = false

    @ObservationIgnored private let microphone: Microphone
    @ObservationIgnored private let memos: UnsentMemos
    @ObservationIgnored private var recorder: AVAudioRecorder?
    /// When and where the running recording or the memo on hand was made. Its
    /// note has no place while "Include Location" is off.
    @ObservationIgnored private var made = MediaOrigin()
    @ObservationIgnored private(set) var timer: Timer?
    @ObservationIgnored private var endings: [AnyCancellable] = []

    init(microphone: Microphone = .phone, memos: UnsentMemos = .shared) {
        self.microphone = microphone
        self.memos = memos
    }

    /// Takes up the memo that an earlier visit left, as the screen opens.
    /// SwiftUI can hand the screen the recorder of that visit again.
    func restore() {
        guard !isRecording else { return }
        reset()
        lastError = nil
        for memo in memos.all {
            guard let duration = memo.duration else {
                memos.remove(memo.url)
                lastError = "The last recording could not be saved."
                continue
            }
            recordedURL = memo.url
            recordedDuration = duration
            origin = memo.origin
            made = memo.origin
            return
        }
    }

    /// Notes the place of the recording for a later visit, or leaves it out,
    /// as "Include Location" is switched.
    func keepPlace(_ isKept: Bool) {
        guard let url = recorder?.url ?? recordedURL else { return }
        var origin = made
        if !isKept { origin.place = nil }
        try? memos.note(origin, for: url)
    }

    /// Drops the memo on hand, which was sent or is not wanted.
    func discard() {
        guard let recordedURL else { return }
        memos.remove(recordedURL)
        reset()
    }

    /// Replaces the memo on hand once the new recording runs. `place` is where
    /// the phone is, for a memo that is sent on a later visit.
    func start(at place: MediaOrigin.Place? = nil) async {
        guard await microphone.isAllowed() else {
            lastError = "Microphone access denied. Enable it in Settings."
            return
        }
        let url = memos.newFile()
        let now = Date()
        let origin = MediaOrigin(takenAt: now, tzOffsetMin: EnvelopeBuilder.tzOffsetMinutes(at: now), place: place)
        do {
            try microphone.open()
            try memos.note(origin, for: url)
            let recorder = try microphone.recorder(url)
            recorder.delegate = self
            recorder.isMeteringEnabled = true
            if begin(recorder) {
                made = origin
                memos.keepOnly(url)
                return
            }
            lastError = "Couldn't start recording."
        } catch {
            lastError = error.localizedDescription
        }
        memos.remove(url)
        microphone.close()
    }

    /// Starts `recorder` for `maximumDuration` at most.
    private func begin(_ recorder: AVAudioRecorder) -> Bool {
        guard recorder.record(forDuration: Self.maximumDuration) else { return false }
        self.recorder = recorder
        reset()
        isRecording = true
        lastError = nil
        startTimer(for: recorder)
        endings = [
            NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)
                .filter { $0.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
                    == AVAudioSession.InterruptionType.began.rawValue }
                .sink { [weak self] _ in
                    MainActor.assumeIsolated {
                        self?.wasInterrupted = true
                        self?.stop()
                    }
                },
            // The owner swiped the app closed. A file that nothing closes cannot be played.
            NotificationCenter.default.publisher(for: UIApplication.willTerminateNotification)
                .sink { [weak self] _ in MainActor.assumeIsolated { self?.stop() } },
        ]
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

    private func reset() {
        recordedURL = nil
        recordedDuration = 0
        elapsed = 0
        origin = nil
        wasInterrupted = false
    }

    /// Moves `elapsed` along during a recording. The run loop keeps the timer.
    /// When this object goes with its screen meanwhile, the timer closes the
    /// file for the next visit, ends itself and lets other apps' sound come back.
    private func startTimer(for recorder: AVAudioRecorder) {
        timer?.invalidate()
        let timer = Timer(timeInterval: 0.2, repeats: true) { [weak self, microphone] timer in
            guard self != nil else {
                timer.invalidate()
                recorder.stop()
                microphone.close()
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
            endings = []
            recorder = nil
            isRecording = false
            recordedURL = url
            recordedDuration = elapsed
            microphone.close()
        }
        if let error, recordedURL == url {
            discard()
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

    /// How long the last recording is, and what ended it before Stop.
    var summary: String {
        let recorded = "Recorded \(Self.clock(recordedDuration))"
        if wasInterrupted { return recorded + ", ended by a call, an alarm or another app" }
        return reachedLimit ? recorded + ", stopped at the limit" : recorded
    }
}

/// What a recording needs of the phone. A test hands in one that records nothing.
struct Microphone: Sendable {
    /// Asks the owner the first time.
    var isAllowed: @Sendable () async -> Bool
    /// Takes the audio session, which pauses the sound of other apps.
    var open: @Sendable () throws -> Void
    /// Gives the audio session back, so that other apps' sound can go on.
    var close: @Sendable () -> Void
    /// A recorder that writes to this file.
    var recorder: @Sendable (URL) throws -> AVAudioRecorder

    static let phone = Microphone(
        isAllowed: {
            await withCheckedContinuation { continuation in
                AVAudioApplication.requestRecordPermission { continuation.resume(returning: $0) }
            }
        },
        open: {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker])
            try session.setActive(true)
        },
        close: { try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) },
        recorder: { url in
            try AVAudioRecorder(url: url, settings: [
                AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
                AVSampleRateKey: 44_100.0,
                AVNumberOfChannelsKey: 1,
                AVEncoderAudioQualityKey: AVAudioQuality.high.rawValue,
            ])
        }
    )
}
