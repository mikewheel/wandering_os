import Foundation
import Speech

enum TranscriberError: LocalizedError {
    case unavailable
    case notAuthorized
    var errorDescription: String? {
        switch self {
        case .unavailable: return "On-device transcription is not available here."
        case .notAuthorized: return "Speech recognition access denied."
        }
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

        final class ResumeGuard { var done = false }
        let guardBox = ResumeGuard()

        return try await withCheckedThrowingContinuation { continuation in
            recognizer.recognitionTask(with: request) { result, error in
                if guardBox.done { return }
                if let error {
                    guardBox.done = true
                    continuation.resume(throwing: error)
                    return
                }
                if let result, result.isFinal {
                    guardBox.done = true
                    continuation.resume(returning: result.bestTranscription.formattedString)
                }
            }
        }
    }
}
