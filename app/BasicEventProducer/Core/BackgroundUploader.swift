import Foundation

/// Uploads attachment-bearing requests on a background `URLSession` so an
/// in-flight photo/audio send survives app suspension (PRD §4.4).
///
/// Bodies are staged to disk (background sessions require file uploads). If the
/// process dies mid-upload the continuation is lost and the event stays
/// `sending`; `EventStore.resetInterruptedSends()` re-queues it at next launch,
/// which is safe because `eventId` is the server's idempotency key.
///
/// Each task is described by its event's id, which ties it to the event after a
/// relaunch.
final class BackgroundUploader: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    static let shared = BackgroundUploader(configuration: backgroundConfiguration)

    private var session: URLSession!
    private let lock = NSLock()
    private var continuations: [Int: CheckedContinuation<(Data, URLResponse), Error>] = [:]
    private var buffers: [Int: Data] = [:]
    private var stagedFiles: [Int: URL] = [:]

    /// The app uses `shared`. Tests pass a configuration of their own, because
    /// iOS refuses an unsigned build a background session.
    init(configuration: URLSessionConfiguration) {
        super.init()
        session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
    }

    private static var backgroundConfiguration: URLSessionConfiguration {
        let configuration = URLSessionConfiguration.background(
            withIdentifier: "dev.mbw.BasicEventProducer.attachment-uploads")
        configuration.isDiscretionary = false
        configuration.sessionSendsLaunchEvents = false
        return configuration
    }

    /// Upload a fully-formed multipart request that carries the event's file;
    /// resolves with the response body.
    func upload(_ request: URLRequest, body: Data, eventID: UUID) async throws -> (Data, URLResponse) {
        let staging = FileManager.default.temporaryDirectory
            .appendingPathComponent("upload-\(UUID().uuidString).tmp")
        try body.write(to: staging, options: .atomic)

        return try await withCheckedThrowingContinuation { continuation in
            let task = session.uploadTask(with: request, fromFile: staging)
            task.taskDescription = eventID.uuidString
            lock.withLock {
                continuations[task.taskIdentifier] = continuation
                buffers[task.taskIdentifier] = Data()
                stagedFiles[task.taskIdentifier] = staging
            }
            task.resume()
            // Cancelled while the body was written, before `cancel(eventID:)` could find the task.
            if Task.isCancelled { task.cancel() }
        }
    }

    /// Cancels the request that carries the event's file. The session holds a
    /// request until the network returns, and goes on with it across a
    /// relaunch, so the app may not have made it.
    func cancel(eventID: UUID) {
        session.getAllTasks { tasks in
            for task in tasks where task.taskDescription == eventID.uuidString { task.cancel() }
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
