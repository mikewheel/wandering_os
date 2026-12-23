import Network
import XCTest
@testable import BasicEventProducer

/// Uploads to listeners on this machine that take the connection and never
/// answer, so each goes on until it is cancelled.
@MainActor
final class BackgroundUploaderTests: XCTestCase {
    private let uploader = BackgroundUploader(configuration: .ephemeral)
    private var listeners: [NWListener] = []

    override func tearDown() async throws {
        for listener in listeners { listener.cancel() }
    }

    func testCancelStopsTheUploadOfThatEventOnly() async throws {
        let stopped = UUID(), other = UUID()
        var ended: [UUID] = []
        let uploads = [try await startUpload(eventID: stopped) { ended.append(stopped) },
                       try await startUpload(eventID: other) { ended.append(other) }]

        uploader.cancel(eventID: stopped)
        await assertCancelled(uploads[0])
        try await Task.sleep(for: .milliseconds(100))   // time for the other one to end too
        XCTAssertEqual(ended, [stopped])

        uploader.cancel(eventID: other)
        await assertCancelled(uploads[1])
    }

    /// `cancel(eventID:)` finds only an upload whose body is on disk. The
    /// producer cancels the Swift task as well, for the moment before that.
    func testAnUploadCancelledWhileItsBodyIsWrittenDoesNotStart() async throws {
        let request = try await unansweredRequest()
        let upload = Task { [uploader] in
            withUnsafeCurrentTask { $0?.cancel() }
            _ = try await uploader.upload(request, body: Data("body".utf8), eventID: UUID())
        }
        await assertCancelled(upload)
    }

    /// Returns once the upload has reached its listener.
    private func startUpload(eventID: UUID, onEnd: @escaping @MainActor () -> Void) async throws -> Task<Void, Error> {
        let connected = expectation(description: "the upload has started")
        connected.assertForOverFulfill = false
        let request = try await unansweredRequest { connected.fulfill() }
        let upload = Task { [uploader] in
            defer { onEnd() }
            _ = try await uploader.upload(request, body: Data("body".utf8), eventID: eventID)
        }
        await fulfillment(of: [connected], timeout: 10)
        return upload
    }

    /// A request to a listener of its own.
    private func unansweredRequest(onConnection: @escaping () -> Void = {}) async throws -> URLRequest {
        let listener = try NWListener(using: .tcp)
        listeners.append(listener)
        let ready = expectation(description: "the listener has a port")
        listener.stateUpdateHandler = { if case .ready = $0 { ready.fulfill() } }
        listener.newConnectionHandler = { connection in
            connection.start(queue: .main)
            onConnection()
        }
        listener.start(queue: .main)
        await fulfillment(of: [ready], timeout: 10)

        var request = URLRequest(url: URL(string: "https://127.0.0.1:\(try XCTUnwrap(listener.port).rawValue)/v1/produce")!)
        request.httpMethod = "POST"
        request.timeoutInterval = 10   // ends the test when a cancel does not
        return request
    }

    private func assertCancelled(_ upload: Task<Void, Error>) async {
        do {
            try await upload.value
            XCTFail("the listener never answers")
        } catch {
            XCTAssertEqual((error as? URLError)?.code, .cancelled)
        }
    }
}
