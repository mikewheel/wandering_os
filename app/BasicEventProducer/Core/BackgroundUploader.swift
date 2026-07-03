import Foundation

/// Uploads attachment-bearing requests on a background `URLSession` so an
/// in-flight photo/audio send survives app suspension (PRD §4.4).
///
/// Bodies are staged to disk (background sessions require file uploads). If the
/// process dies mid-upload the continuation is lost and the event stays
/// `sending`; `EventStore.resetInterruptedSends()` re-queues it at next launch,
/// which is safe because `eventId` is the server's idempotency key.
final class BackgroundUploader: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    static let shared = BackgroundUploader()

    private var session: URLSession!
    private let lock = NSLock()
    private var continuations: [Int: CheckedContinuation<(Data, URLResponse), Error>] = [:]
    private var buffers: [Int: Data] = [:]
    private var stagedFiles: [Int: URL] = [:]

    private override init() {
        super.init()
        let config = URLSessionConfiguration.background(
            withIdentifier: "dev.mbw.BasicEventProducer.attachment-uploads")
        config.isDiscretionary = false
        config.sessionSendsLaunchEvents = false
        session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
    }

    /// Upload a fully-formed multipart request; resolves with the response body.
    func upload(_ request: URLRequest, body: Data) async throws -> (Data, URLResponse) {
        let staging = FileManager.default.temporaryDirectory
            .appendingPathComponent("upload-\(UUID().uuidString).tmp")
        try body.write(to: staging, options: .atomic)

        return try await withCheckedThrowingContinuation { continuation in
            let task = session.uploadTask(with: request, fromFile: staging)
            lock.withLock {
                continuations[task.taskIdentifier] = continuation
                buffers[task.taskIdentifier] = Data()
                stagedFiles[task.taskIdentifier] = staging
            }
            task.resume()
        }
    }

    // MARK: URLSessionDataDelegate

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        lock.withLock { buffers[dataTask.taskIdentifier]?.append(data) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let id = task.taskIdentifier
        let (continuation, data, staged) = lock.withLock {
            let result = (continuations[id], buffers[id] ?? Data(), stagedFiles[id])
            continuations[id] = nil
            buffers[id] = nil
            stagedFiles[id] = nil
            return result
        }
        if let staged { try? FileManager.default.removeItem(at: staged) }
        guard let continuation else { return }

        if let error {
            continuation.resume(throwing: error)
        } else if let response = task.response {
            continuation.resume(returning: (data, response))
        } else {
            continuation.resume(throwing: URLError(.badServerResponse))
        }
    }
}
