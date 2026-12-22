import Foundation

/// One attachment file on its way to an upload link.
struct AttachmentUpload {
    let eventID: UUID
    /// Where the file lands in S3: `uploads/<eventId>/attachment.<ext>`.
    let uploadKey: String
    /// The request to the link, with the headers the link was signed for.
    let request: URLRequest
    /// The file in the blob store, read as it is sent.
    let file: URL
}

/// How an upload ended.
struct AttachmentUploadResult: Equatable, Sendable {
    enum Outcome: Equatable, Sendable {
        /// S3 answered with this status.
        case answered(statusCode: Int)
        /// The request ended without an answer.
        case failed(message: String)
        /// The task was cancelled, by `cancel(eventID:)` or by iOS after a force quit.
        case cancelled
    }

    let eventID: UUID
    let uploadKey: String
    let outcome: Outcome
}

/// How far an attachment upload has gone.
struct UploadProgress: Equatable {
    var sent: Int64
    var total: Int64

    var fraction: Double { total > 0 ? min(1, Double(sent) / Double(total)) : 0 }

    /// "Uploading 42% of 86 MB"
    var label: String {
        let size = ByteCountFormatter.string(fromByteCount: total, countStyle: .file)
        return "Uploading \(Int(fraction * 100))% of \(size)"
    }
}

/// The answer of `POST /v1/uploads`: where to send the file, and how.
struct UploadLink: Decodable, Equatable {
    let uploadKey: String
    let url: URL
    let method: String
    let headers: [String: String]

    /// The request that sends the file: the link's method and the headers it
    /// was signed for. The link carries its own signature, so the bearer token
    /// stays off it.
    func request(allowsExpensiveNetworkAccess: Bool) -> URLRequest {
        var request = URLRequest(url: url)
        request.httpMethod = method
        for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
        request.allowsExpensiveNetworkAccess = allowsExpensiveNetworkAccess
        return request
    }
}

/// Sends attachment files to upload links. `AttachmentUploader` is the one the
/// app uses; tests use a fake.
@MainActor
protocol AttachmentUploading: AnyObject {
    func start(_ upload: AttachmentUpload) throws
    /// Events whose upload is under way, including uploads started before a relaunch.
    func activeEventIDs() async -> Set<UUID>
    func cancel(eventID: UUID)
}

/// Receives what the uploader reports. `EventProducer` is the one the app uses.
@MainActor
protocol AttachmentUploadDelegate: AnyObject {
    /// Returns the work the result started, such as sending the event, so the
    /// uploader can wait for it before iOS suspends the app again.
    @discardableResult
    func uploadFinished(_ result: AttachmentUploadResult) -> Task<Void, Never>?
    func uploadProgressed(eventID: UUID, sent: Int64, total: Int64)
}

enum AttachmentUploaderError: LocalizedError {
    case inactive

    var errorDescription: String? { "The upload session is not running" }
}

/// Uploads attachment files from the blob store straight to S3, on a
/// background `URLSession` of their own. iOS runs the transfers while the app
/// is suspended, and launches the app in the background when they end, so the
/// event can go out without the owner opening the app.
///
/// The app calls `activate(delegate:)` at launch. A session created later
/// would miss the results of uploads that ended while the app was not running.
/// Each task is described as `<eventId> <uploadKey>`, which ties its result to
/// the event after a relaunch.
@MainActor
final class AttachmentUploader: NSObject, AttachmentUploading {
    nonisolated static let shared = AttachmentUploader()
    nonisolated static let sessionIdentifier = "dev.mbw.BasicEventProducer.attachment-files"

    private var session: URLSession?
    private weak var delegate: AttachmentUploadDelegate?
    /// Last whole percent reported per task, so a screen redraws once per percent.
    private var reportedPercent: [Int: Int] = [:]
    /// Sends started by finished uploads that have not ended yet.
    private var followUps: [Task<Void, Never>] = []
    /// From `application(_:handleEventsForBackgroundURLSession:completionHandler:)`.
    private var backgroundEventsHandler: (() -> Void)?
    private var backgroundEventsDelivered = false

    private nonisolated override init() { super.init() }

    /// Creates the background session, which then reports to `delegate`.
    func activate(delegate: AttachmentUploadDelegate) {
        self.delegate = delegate
        guard session == nil else { return }
        let configuration = URLSessionConfiguration.background(withIdentifier: Self.sessionIdentifier)
        configuration.isDiscretionary = false
        configuration.sessionSendsLaunchEvents = true
        // Callbacks arrive on the main queue, in order, so results reach the
        // delegate before `urlSessionDidFinishEvents`.
        session = URLSession(configuration: configuration, delegate: self, delegateQueue: .main)
    }

    func start(_ upload: AttachmentUpload) throws {
        guard let session else { throw AttachmentUploaderError.inactive }
        guard FileManager.default.fileExists(atPath: upload.file.path) else {
            throw CocoaError(.fileReadNoSuchFile)
        }
        let task = session.uploadTask(with: upload.request, fromFile: upload.file)
        task.taskDescription = Self.describe(upload.eventID, upload.uploadKey)
        task.resume()
    }

    func activeEventIDs() async -> Set<UUID> {
        guard let session else { return [] }
        let tasks = await session.allTasks
        return Set(tasks.filter { $0.state == .running || $0.state == .suspended }
            .compactMap { Self.parse($0.taskDescription)?.eventID })
    }

    func cancel(eventID: UUID) {
        session?.getAllTasks { tasks in
            for task in tasks where Self.parse(task.taskDescription)?.eventID == eventID { task.cancel() }
        }
    }

    /// iOS launched or woke the app for this session's events. `completion`
    /// runs once they are delivered and the sends they started have ended.
    func handleBackgroundEvents(completion: @escaping () -> Void) {
        backgroundEventsHandler = completion
        finishBackgroundEvents()
    }

    private func finishBackgroundEvents() {
        guard backgroundEventsDelivered, let handler = backgroundEventsHandler else { return }
        backgroundEventsDelivered = false
        backgroundEventsHandler = nil
        handler()
    }

    private func track(_ work: Task<Void, Never>) {
        followUps.append(work)
        Task {
            await work.value
            followUps.removeAll { $0 == work }
        }
    }

    nonisolated private static func describe(_ eventID: UUID, _ uploadKey: String) -> String {
        "\(eventID.uuidString) \(uploadKey)"
    }

    nonisolated private static func parse(_ description: String?) -> (eventID: UUID, uploadKey: String)? {
        guard let parts = description?.split(separator: " ", maxSplits: 1), parts.count == 2,
              let eventID = UUID(uuidString: String(parts[0])) else { return nil }
        return (eventID, String(parts[1]))
    }

    nonisolated private static func outcome(of task: URLSessionTask, error: Error?) -> AttachmentUploadResult.Outcome {
        if let error = error as NSError? {
            let cancelled = error.domain == NSURLErrorDomain && error.code == NSURLErrorCancelled
            return cancelled ? .cancelled : .failed(message: error.localizedDescription)
        }
        guard let http = task.response as? HTTPURLResponse else {
            return .failed(message: ProducerError.badResponse.localizedDescription)
        }
        return .answered(statusCode: http.statusCode)
    }
}

extension AttachmentUploader: URLSessionTaskDelegate {
    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64,
                                totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
        guard let (eventID, _) = Self.parse(task.taskDescription), totalBytesExpectedToSend > 0 else { return }
        let taskID = task.taskIdentifier
        MainActor.assumeIsolated {
            let percent = Int(totalBytesSent * 100 / totalBytesExpectedToSend)
            guard reportedPercent[taskID] != percent else { return }
            reportedPercent[taskID] = percent
            delegate?.uploadProgressed(eventID: eventID, sent: totalBytesSent, total: totalBytesExpectedToSend)
        }
    }

    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let (eventID, uploadKey) = Self.parse(task.taskDescription) else { return }
        let result = AttachmentUploadResult(eventID: eventID, uploadKey: uploadKey,
                                            outcome: Self.outcome(of: task, error: error))
        let taskID = task.taskIdentifier
        MainActor.assumeIsolated {
            reportedPercent[taskID] = nil
            if let work = delegate?.uploadFinished(result) { track(work) }
        }
    }

    nonisolated func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        MainActor.assumeIsolated {
            let waiting = followUps
            Task {
                for work in waiting { await work.value }
                backgroundEventsDelivered = true
                finishBackgroundEvents()
            }
        }
    }
}
