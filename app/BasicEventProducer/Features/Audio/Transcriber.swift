import Foundation
@preconcurrency import Speech

enum TranscriberError: LocalizedError {
    case unavailable
    case notAuthorized
    case timedOut
    var errorDescription: String? {
        switch self {
        case .unavailable: return "On-device transcription is not available here."
        case .notAuthorized: return "Speech recognition access denied."
        case .timedOut: return "Transcription timed out."
        }
    }
}

/// Guarantees a `CheckedContinuation` is resumed exactly once, even across the
/// recognition callback and a safety timeout firing on different queues.
private final class ResumeOnce: @unchecked Sendable {
    private let lock = NSLock()
    private var done = false
    private let continuation: CheckedContinuation<String, Error>
    init(_ continuation: CheckedContinuation<String, Error>) { self.continuation = continuation }
    func resume(_ result: Result<String, Error>) {
        lock.lock()
        defer { lock.unlock() }
        guard !done else { return }
        done = true
        continuation.resume(with: result)
    }
}

/// On-device speech-to-text over a recorded audio file, using the Speech framework.
enum Transcriber {
    static var isOnDeviceAvailable: Bool {
        guard let recognizer = SFSpeechRecognizer() else { return false }
        return recognizer.supportsOnDeviceRecognition
    }

    static func requestAuthorization() async -> Bool {
        await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { status in
                continuation.resume(returning: status == .authorized)
            }
        }
    }

    static func transcribe(url: URL) async throws -> String {
        guard await requestAuthorization() else { throw TranscriberError.notAuthorized }
        guard let recognizer = SFSpeechRecognizer(), recognizer.isAvailable else {
            throw TranscriberError.unavailable
        }
        let request = SFSpeechURLRecognitionRequest(url: url)
        request.requiresOnDeviceRecognition = recognizer.supportsOnDeviceRecognition

        return try await withCheckedThrowingContinuation { continuation in
            let once = ResumeOnce(continuation)
            let task = recognizer.recognitionTask(with: request) { result, error in
                if let error {
                    once.resume(.failure(error))
                } else if let result, result.isFinal {
                    once.resume(.success(result.bestTranscription.formattedString))
                }
                // Non-final partial results are ignored; ResumeOnce keeps us safe.
            }
            // Safety net: URL recognition can end without ever delivering a final
            // result or an error (e.g. silence), which would otherwise hang the await.
            DispatchQueue.main.asyncAfter(deadline: .now() + 60) {
                task.cancel()
                once.resume(.failure(TranscriberError.timedOut))
            }
        }
    }
}
