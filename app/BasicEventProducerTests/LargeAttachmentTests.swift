import XCTest
@testable import BasicEventProducer

/// An attachment over 4 MiB goes to S3 through a link from `/v1/uploads`, and
/// its event follows, naming the upload in place of a file part.
@MainActor
final class LargeAttachmentTests: XCTestCase {
    private var fixture: StoreFixture!
    private var uploader: FakeUploader!
    private var clock = Date(timeIntervalSince1970: 1_000_000)
    private var network = NetworkStatus(isOnline: true, isExpensive: false)
    /// Every request the producer made, in order.
    private var sent: [(request: URLRequest, body: Data)] = []
    /// Answer to `/v1/uploads`; nil hands out a link.
    private var linkReply: (status: Int, body: String)?
    /// Runs before `/v1/uploads` answers.
    private var duringLinkRequest: (() async -> Void)?
    /// Runs while produce is answering.
    private var duringProduce: (() -> Void)?
    private var produceStatus = 202
    private var produceBody = "{}"

    private var store: EventStore { fixture.store }
    private let limit = EventProducer.inlineAttachmentLimit

    override func setUp() async throws {
        fixture = try StoreFixture()
        fixture.settings.produceURLString = "https://api.example.test/v1/produce"
        fixture.settings.authToken = "test-owner-token"
        uploader = FakeUploader()
    }

    override func tearDown() async throws {
        // The files are in the app's own blob folder, and most are over 4 MiB.
        for filename in fixture.allEvents.compactMap(\.blobFilename) { BlobStore.shared.delete(filename) }
    }

    private func makeProducer() -> EventProducer {
        EventProducer(settings: fixture.settings, store: store,
                      network: { [unowned self] in network },
                      transport: { [unowned self] request, body, _ in try await respond(to: request, body: body) },
                      uploader: uploader,
                      now: { [unowned self] in clock })
    }

    private func respond(to request: URLRequest, body: Data) async throws -> (Data, URLResponse) {
        sent.append((request, body))
        let url = try XCTUnwrap(request.url)
        guard url.lastPathComponent == "uploads" else {
            duringProduce?()
            return (Data(produceBody.utf8), HTTPURLResponse.stub(produceStatus, url: url))
        }
        await duringLinkRequest?()
        if let linkReply { return (Data(linkReply.body.utf8), HTTPURLResponse.stub(linkReply.status, url: url)) }
        let asked = try XCTUnwrap(try JSONSerialization.jsonObject(with: body) as? [String: Any])
        let eventId = try XCTUnwrap(asked["eventId"] as? String)
        let link: [String: Any] = [
            "uploadKey": "uploads/\(eventId)/attachment.mov",
            "url": "https://assets.example.test/uploads/\(eventId)/attachment.mov?X-Amz-Signature=abc",
            "method": "PUT",
            "headers": ["content-type": asked["contentType"] as? String ?? ""],
            "expiresAt": "2026-12-22T09:15:00.000Z",
        ]
        return (try JSONSerialization.data(withJSONObject: link), HTTPURLResponse.stub(200, url: url))
    }

    // MARK: Helpers

    private func video(bytes: Int) -> Event {
        store.create(type: .video, text: "harbor", blob: (Data(count: bytes), "video/quicktime", "mov"))
    }

    private func key(of event: Event) -> String { "uploads/\(event.wireID)/attachment.mov" }

    private var paths: [String] { sent.compactMap { $0.request.url?.lastPathComponent } }

    /// Bodies of the `/v1/uploads` requests.
    private var linkRequests: [[String: Any]] {
        sent.filter { $0.request.url?.lastPathComponent == "uploads" }
            .compactMap { try? JSONSerialization.jsonObject(with: $0.body) as? [String: Any] }
    }

    private var produceRequests: [Data] {
        sent.filter { $0.request.url?.lastPathComponent == "produce" }.map(\.body)
    }

    private static func hasFilePart(_ body: Data) -> Bool {
        body.range(of: Data("name=\"attachment\"".utf8)) != nil
    }

    /// The `event` part of a produce body.
    private static func envelope(in body: Data) throws -> [String: Any] {
        let parts = String(decoding: body, as: UTF8.self).components(separatedBy: "\r\n\r\n")
        let json = try XCTUnwrap(parts.dropFirst().first?.components(separatedBy: "\r\n").first)
        return try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
    }

    /// The uploader reports the end of an upload, and the producer finishes what it starts.
    private func finishUpload(of event: Event, with producer: EventProducer,
                              _ outcome: AttachmentUploadResult.Outcome) async {
        uploader.running.remove(event.id)
        let result = AttachmentUploadResult(eventID: event.id, uploadKey: key(of: event), outcome: outcome)
        await producer.uploadFinished(result)?.value
    }

    // MARK: Routing by size

    func testAFileOfExactly4MiBGoesInline() async {
        let producer = makeProducer()
        let clip = video(bytes: limit)
        await producer.trySend(clip)
        XCTAssertEqual(paths, ["produce"])
        XCTAssertTrue(Self.hasFilePart(sent[0].body))
        XCTAssertTrue(uploader.started.isEmpty)
        XCTAssertEqual(clip.status, .sent)
    }

    func testALargerFileGoesThroughAnUploadLink() async throws {
        let producer = makeProducer()
        let clip = video(bytes: limit + 1)
        await producer.trySend(clip)

        let linkRequest = try XCTUnwrap(sent.first?.request)
        XCTAssertEqual(linkRequest.url?.absoluteString, "https://api.example.test/v1/uploads")
        XCTAssertEqual(linkRequest.httpMethod, "POST")
        XCTAssertEqual(linkRequest.value(forHTTPHeaderField: "Authorization"), "Bearer test-owner-token")
        XCTAssertEqual(linkRequest.value(forHTTPHeaderField: "Content-Type"), "application/json")
        let asked = try XCTUnwrap(linkRequests.first)
        XCTAssertEqual(asked["eventId"] as? String, clip.wireID)
        XCTAssertEqual(asked["contentType"] as? String, "video/quicktime")
        XCTAssertEqual(asked["bytes"] as? Int, limit + 1)

        let upload = try XCTUnwrap(uploader.started.first)
        XCTAssertEqual(upload.eventID, clip.id)
        XCTAssertEqual(upload.uploadKey, key(of: clip))
        XCTAssertEqual(upload.request.url?.absoluteString,
                       "https://assets.example.test/uploads/\(clip.wireID)/attachment.mov?X-Amz-Signature=abc")
        XCTAssertEqual(upload.request.httpMethod, "PUT")
        XCTAssertEqual(upload.request.value(forHTTPHeaderField: "content-type"), "video/quicktime")
        XCTAssertNil(upload.request.value(forHTTPHeaderField: "Authorization"), "the link carries its own signature")
        XCTAssertEqual(upload.file, BlobStore.shared.url(for: try XCTUnwrap(clip.blobFilename)))
        XCTAssertEqual(clip.status, .sending)
        XCTAssertEqual(paths, ["uploads"], "the event waits for its file")

        await finishUpload(of: clip, with: producer, .answered(statusCode: 200))
        XCTAssertEqual(paths, ["uploads", "produce"])
        let body = try XCTUnwrap(produceRequests.first)
        let attachment = try Self.envelope(in: body)["attachment"] as? [String: Any]
        XCTAssertEqual(attachment?["uploadKey"] as? String, key(of: clip))
        XCTAssertFalse(Self.hasFilePart(body))
        XCTAssertEqual(clip.status, .sent)
    }

    /// Only the route of an imported workout goes after them.
    func testUploadsGoLastAmongTheCapturesOfAPass() async throws {
        let producer = makeProducer()
        let point = store.create(type: .locationStream, metadata: ["source": "apple_watch"], capturedHere: false)
        let clip = video(bytes: limit + 1)
        let photo = store.create(type: .photo, blob: (Data(count: 1_000), "image/jpeg", "jpg"))
        let note = store.create(type: .note, text: "after the clip")
        await producer.resendDue()
        XCTAssertEqual(paths, ["produce", "produce", "uploads", "produce"])
        XCTAssertEqual(try produceRequests.map { try Self.envelope(in: $0)["type"] as? String },
                       ["photo", "note", "location_stream"])
        XCTAssertEqual([photo.status, note.status, clip.status, point.status], [.sent, .sent, .sending, .sent])
    }

    /// After three failures each of the edits goes alone.
    func testEditsThatTheServerKeepsFailingHoldBackNoUpload() async {
        let producer = makeProducer()
        for text in ["First", "Second"] { store.edit(fixture.attempted(.note, text: "Old"), text: text) }
        produceStatus = 500
        for _ in 0..<3 {
            await producer.resendDue()
            clock += RetryPolicy.maxDelay
        }
        sent = []
        let clip = video(bytes: limit + 1)
        await producer.resendDue()
        XCTAssertEqual(paths, ["produce", "uploads", "produce"])
        XCTAssertEqual(clip.status, .sending)
    }

    // MARK: Retries

    func testAFailedProduceAfterTheUploadRetriesWithoutUploadingAgain() async {
        let producer = makeProducer()
        let clip = video(bytes: limit + 1)
        await producer.trySend(clip)
        produceStatus = 503
        await finishUpload(of: clip, with: producer, .answered(statusCode: 200))
        XCTAssertEqual(clip.status, .failed)
        XCTAssertEqual(clip.attachmentUploadKey, key(of: clip))

        produceStatus = 202
        clock += RetryPolicy.maxDelay
        await producer.resendDue()
        XCTAssertEqual(clip.status, .sent)
        XCTAssertEqual(paths, ["uploads", "produce", "produce"])
        XCTAssertEqual(uploader.started.count, 1)
    }

    func testAnExpiredLinkIsReplacedOnTheNextAttempt() async {
        let producer = makeProducer()
        let clip = video(bytes: limit + 1)
        await producer.trySend(clip)
        await finishUpload(of: clip, with: producer, .answered(statusCode: 403))
        XCTAssertEqual(clip.status, .failed)
        XCTAssertFalse(clip.isRejected)
        // S3 also answers 403 for a missing grant, so the message names the answer and not a cause.
        XCTAssertEqual(clip.lastError, "S3 refused the upload (HTTP 403) — will retry with a new link")
        XCTAssertNil(clip.attachmentUploadKey)

        clock += RetryPolicy.maxDelay
        await producer.resendDue()
        XCTAssertEqual(paths, ["uploads", "uploads"])
        XCTAssertEqual(uploader.started.count, 2)
        XCTAssertEqual(clip.status, .sending)
    }

    func testAnUploadCutOffByTheNetworkIsRetried() async {
        let producer = makeProducer()
        let clip = video(bytes: limit + 1)
        await producer.trySend(clip)
        await finishUpload(of: clip, with: producer, .failed(message: "The network connection was lost."))
        XCTAssertEqual(clip.status, .failed)
        XCTAssertFalse(clip.isRejected)
        XCTAssertEqual(clip.lastError, "The network connection was lost.")

        clock += RetryPolicy.maxDelay
        await producer.resendDue()
        XCTAssertEqual(uploader.started.count, 2)
    }

    func testAMissingUploadIsUploadedAgain() async {
        let producer = makeProducer()
        let clip = video(bytes: limit + 1)
        await producer.trySend(clip)
        produceStatus = 409
        produceBody = #"{"error":"attachment upload not found","code":"upload_missing"}"#
        await finishUpload(of: clip, with: producer, .answered(statusCode: 200))
        XCTAssertEqual(clip.status, .failed)
        XCTAssertFalse(clip.isRejected)
        XCTAssertNil(clip.attachmentUploadKey)
        XCTAssertEqual(clip.lastError, "attachment upload not found")

        produceStatus = 202
        clock += RetryPolicy.maxDelay
        await producer.resendDue()
        XCTAssertEqual(paths, ["uploads", "produce", "uploads"])
        XCTAssertEqual(uploader.started.count, 2)
    }

    func testALinkRefusedForTheFileSizeIsNotRetried() async {
        let producer = makeProducer()
        let clip = video(bytes: limit + 1)
        let refusal = "attachment is 312 MB — the cap is 250 MB; trim or compress it, or keep the original in Photos"
        linkReply = (413, #"{"error":"\#(refusal)"}"#)
        await producer.trySend(clip)
        XCTAssertEqual(clip.status, .failed)
        XCTAssertTrue(clip.isRejected)
        XCTAssertEqual(clip.lastError, refusal)
        XCTAssertTrue(uploader.started.isEmpty)

        clock += RetryPolicy.maxDelay
        await producer.resendDue()
        XCTAssertEqual(paths, ["uploads"], "no automatic retry")
    }

    /// A single server error can be the fault of its own file, and two in a
    /// row are most likely the server's, as with any other request of a pass.
    func testServerErrorsForLinksCountForThePass() async {
        let producer = makeProducer()
        let clips = (0..<3).map { _ in video(bytes: limit + 1) }
        linkReply = (503, "{}")
        duringLinkRequest = { [unowned self] in if linkRequests.count == 2 { linkReply = nil } }
        await producer.resendDue()
        XCTAssertEqual(clips.map(\.status), [.failed, .sending, .sending])

        sent = []
        duringLinkRequest = nil
        linkReply = (503, "{}")
        for _ in 0..<3 { _ = video(bytes: limit + 1) }
        await producer.resendDue()
        XCTAssertEqual(linkRequests.count, 2)
    }

    func testAnUploadStillRunningAfterARelaunchIsNotStartedAgain() async {
        let clip = video(bytes: limit + 1)
        await makeProducer().trySend(clip)
        XCTAssertEqual(uploader.started.count, 1)
        store.resetInterruptedSends()   // as at launch
        XCTAssertEqual(clip.status, .failed)

        let relaunched = makeProducer()
        await relaunched.resendDue()
        XCTAssertEqual(uploader.started.count, 1, "the upload from before the relaunch goes on")
        XCTAssertEqual(paths, ["uploads"])
        XCTAssertEqual(clip.status, .sending)

        await finishUpload(of: clip, with: relaunched, .answered(statusCode: 200))
        XCTAssertEqual(clip.status, .sent)
    }

    func testAnUploadThatEndedWhileTheAppWasClosedStillCounts() async {
        let clip = video(bytes: limit + 1)
        await makeProducer().trySend(clip)
        store.resetInterruptedSends()

        let relaunched = makeProducer()
        await finishUpload(of: clip, with: relaunched, .answered(statusCode: 200))
        XCTAssertEqual(clip.status, .sent)
        XCTAssertEqual(uploader.started.count, 1)
    }

    func testAnUploadStillRunningAfterARelaunchShowsAsSendingWithoutAPass() async {
        fixture.settings.autoSend = false
        let clip = video(bytes: limit + 1)
        await makeProducer().send(clip)   // a tap on Send
        store.resetInterruptedSends()      // as at launch
        XCTAssertEqual(clip.status, .failed)

        // With auto-send off no pass runs, and the upload from before the relaunch reports progress.
        let relaunched = makeProducer()
        relaunched.uploadProgressed(eventID: clip.id, sent: 2_000_000, total: Int64(limit + 1))
        XCTAssertEqual(clip.status, .sending)
        XCTAssertEqual(relaunched.uploadProgress[clip.id], UploadProgress(sent: 2_000_000, total: Int64(limit + 1)))
        XCTAssertTrue(relaunched.canCancelUpload(clip))

        await finishUpload(of: clip, with: relaunched, .answered(statusCode: 200))
        XCTAssertEqual(clip.status, .sent)
        XCTAssertEqual(uploader.started.count, 1)
    }

    func testAnEarlierUploadThatEndsWhileALinkIsRequestedStartsNoSecondUpload() async {
        let clip = video(bytes: limit + 1)
        await makeProducer().trySend(clip)
        store.resetInterruptedSends()
        // The upload from before the relaunch has ended, and its result is still on its way.
        uploader.running.remove(clip.id)

        let relaunched = makeProducer()
        var finishing: Task<Void, Never>?
        duringLinkRequest = { [unowned self] in
            duringLinkRequest = nil
            finishing = relaunched.uploadFinished(.init(eventID: clip.id, uploadKey: key(of: clip),
                                                        outcome: .answered(statusCode: 200)))
        }
        await relaunched.resendDue()
        await finishing?.value
        XCTAssertEqual(linkRequests.count, 2)
        XCTAssertEqual(uploader.started.count, 1, "the file is in S3 already")
        XCTAssertEqual(produceRequests.count, 1)
        XCTAssertEqual(clip.status, .sent)
    }

    func testASecondReportOfTheSameUploadSendsTheEventOnce() async {
        let producer = makeProducer()
        let clip = video(bytes: limit + 1)
        await producer.trySend(clip)
        var duplicate: Task<Void, Never>?
        duringProduce = { [unowned self] in
            duringProduce = nil
            duplicate = producer.uploadFinished(.init(eventID: clip.id, uploadKey: key(of: clip),
                                                      outcome: .answered(statusCode: 200)))
        }
        await finishUpload(of: clip, with: producer, .answered(statusCode: 200))
        await duplicate?.value
        XCTAssertEqual(produceRequests.count, 1)
        XCTAssertEqual(clip.status, .sent)
    }

    func testAForceQuitUploadStartsAgain() async {
        let clip = video(bytes: limit + 1)
        await makeProducer().trySend(clip)
        store.resetInterruptedSends()

        // iOS cancels the tasks of an app the owner force-quit and reports them at the next launch.
        let relaunched = makeProducer()
        await finishUpload(of: clip, with: relaunched, .cancelled)
        XCTAssertEqual(clip.status, .failed)
        await relaunched.resendDue()
        XCTAssertEqual(uploader.started.count, 2)
    }

    // MARK: Wi-Fi only

    func testOnlyTheUploadWaitsForWiFi() async {
        fixture.settings.wifiOnlyLargeAttachments = true
        network.isExpensive = true
        let producer = makeProducer()
        let clip = video(bytes: limit + 1)
        await producer.trySend(clip)
        XCTAssertTrue(sent.isEmpty)
        XCTAssertEqual(clip.status, .pending)

        network.isExpensive = false
        await producer.resendDue()
        XCTAssertEqual(uploader.started.first?.request.allowsExpensiveNetworkAccess, false,
                       "an upload begun on Wi-Fi waits if the phone drops to cellular")

        network.isExpensive = true
        produceStatus = 503
        await finishUpload(of: clip, with: producer, .answered(statusCode: 200))
        XCTAssertEqual(produceRequests.count, 1, "the event goes out on cellular once its file is uploaded")

        produceStatus = 202
        clock += RetryPolicy.maxDelay
        await producer.resendDue()
        XCTAssertEqual(clip.status, .sent)
    }

    func testUploadsUseCellularWithTheToggleOff() async {
        let producer = makeProducer()
        await producer.trySend(video(bytes: limit + 1))
        XCTAssertEqual(uploader.started.first?.request.allowsExpensiveNetworkAccess, true)
    }

    // MARK: Deleting and cancelling

    func testDeletingAnEventDuringItsUploadCancelsTheUpload() async {
        let producer = makeProducer()
        store.onRemove = { [weak producer] in producer?.stopUpload(of: $0) }
        let clip = video(bytes: limit + 1)
        let id = clip.id
        let uploadKey = key(of: clip)
        await producer.trySend(clip)

        store.deleteEverywhere([clip])
        XCTAssertEqual(uploader.cancelled, [id])
        XCTAssertNil(producer.uploadProgress[id])

        for outcome in [AttachmentUploadResult.Outcome.cancelled, .answered(statusCode: 200)] {
            await producer.uploadFinished(.init(eventID: id, uploadKey: uploadKey, outcome: outcome))?.value
        }
        XCTAssertTrue(produceRequests.isEmpty)
        XCTAssertEqual(store.events(matching: [.pending]).map(\.type), [.eventDelete])
    }

    func testDeletingAnEventWhileItsLinkIsRequestedStartsNoUpload() async {
        let producer = makeProducer()
        let clip = video(bytes: limit + 1)
        duringLinkRequest = { [store] in store.deleteEverywhere([clip]) }
        await producer.trySend(clip)
        XCTAssertTrue(uploader.started.isEmpty)
    }

    func testACancelledUploadWaitsForATap() async {
        let producer = makeProducer()
        let clip = video(bytes: limit + 1)
        await producer.trySend(clip)
        XCTAssertTrue(producer.canCancelUpload(clip))

        producer.cancelUpload(clip)
        XCTAssertEqual(uploader.cancelled, [clip.id])
        XCTAssertEqual(clip.status, .failed)
        XCTAssertEqual(clip.lastError, EventProducer.uploadCancelledMessage)
        XCTAssertFalse(producer.canCancelUpload(clip))
        XCTAssertNil(producer.uploadProgress[clip.id])

        await finishUpload(of: clip, with: producer, .cancelled)
        XCTAssertEqual(clip.lastError, EventProducer.uploadCancelledMessage)
        clock += RetryPolicy.maxDelay
        await producer.resendDue()
        XCTAssertEqual(uploader.started.count, 1, "no automatic restart")

        await producer.send(clip)
        XCTAssertEqual(uploader.started.count, 2)
        XCTAssertEqual(clip.status, .sending)
    }

    func testACancelWhileTheLinkIsRequestedHoldsWhenTheRequestFails() async {
        let producer = makeProducer()
        let replies = [(status: 503, body: #"{"error":"service unavailable"}"#),
                       (status: 200, body: #"{"error":"not a link"}"#)]
        for reply in replies {
            let clip = video(bytes: limit + 1)
            linkReply = reply
            duringLinkRequest = {
                XCTAssertTrue(producer.canCancelUpload(clip))
                producer.cancelUpload(clip)
            }
            await producer.trySend(clip)
            XCTAssertEqual(clip.status, .failed, "HTTP \(reply.status)")
            XCTAssertTrue(clip.isRejected, "HTTP \(reply.status)")
            XCTAssertEqual(clip.lastError, EventProducer.uploadCancelledMessage, "HTTP \(reply.status)")
        }

        linkReply = nil
        duringLinkRequest = nil
        clock += RetryPolicy.maxDelay
        await producer.resendDue()
        XCTAssertEqual(linkRequests.count, replies.count, "no automatic restart")
        XCTAssertTrue(uploader.started.isEmpty)
    }

    /// "Cancel upload" and then Send while the first attempt still asks for its
    /// link. `firstAnswer` is what that attempt gets; nil is a link.
    private func sendAgain(_ clip: Event, with producer: EventProducer, firstAnswer: (status: Int, body: String)?,
                           firstEndsLast: Bool) async {
        sent = []
        var isFirstOver = false
        var second: Task<Void, Never>?
        duringLinkRequest = { [unowned self] in
            duringLinkRequest = { [unowned self] in
                if !firstEndsLast { await waitUntil("the first attempt ends") { isFirstOver } }
                linkReply = nil
            }
            producer.cancelUpload(clip)
            let sending = Task { await producer.send(clip) }
            second = sending
            if firstEndsLast {
                await sending.value
            } else {
                await waitUntil("the second attempt asks for a link") { linkRequests.count == 2 }
            }
            linkReply = firstAnswer
        }
        await producer.trySend(clip)
        isFirstOver = true
        await second?.value
    }

    func testASendRightAfterACancelUploadsTheFileOnce() async {
        let producer = makeProducer()
        for firstAnswer in [nil, (status: 503, body: "{}"), (status: 413, body: "{}")] {
            for firstEndsLast in [false, true] {
                let which = "HTTP \(firstAnswer?.status ?? 200), \(firstEndsLast ? "last" : "first")"
                let clip = video(bytes: limit + 1)
                await sendAgain(clip, with: producer, firstAnswer: firstAnswer, firstEndsLast: firstEndsLast)
                XCTAssertEqual(uploader.started.filter { $0.eventID == clip.id }.count, 1, which)
                XCTAssertEqual(clip.status, .sending, which)
                XCTAssertFalse(clip.isRejected, which)
                await finishUpload(of: clip, with: producer, .answered(statusCode: 200))
                XCTAssertEqual(clip.status, .sent, which)
            }
        }
    }

    func testADeletedTripLeavesTheUploadsOfOtherTripsRunning() async {
        let producer = makeProducer()
        let deleted = fixture.trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let gone = video(bytes: limit + 1)
        await producer.trySend(gone)
        fixture.trips.startTrip(named: "Osaka", publishWhileLive: true)
        let kept = video(bytes: limit + 1)
        await producer.trySend(kept)
        producer.uploadProgressed(eventID: kept.id, sent: 2_000_000, total: Int64(limit + 1))

        fixture.trips.markDeleted(deleted.id)
        producer.stopSending(tripID: deleted.id)

        XCTAssertEqual(uploader.cancelled, [gone.id])
        XCTAssertEqual(uploader.running, [kept.id])
        XCTAssertEqual(kept.status, .sending)
        XCTAssertEqual(producer.uploadProgress[kept.id], UploadProgress(sent: 2_000_000, total: Int64(limit + 1)))
    }

    func testTheUploadOfADeletedTripsEventStops() async {
        let producer = makeProducer()
        let trip = fixture.trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let clip = video(bytes: limit + 1)
        await producer.trySend(clip)
        XCTAssertEqual(clip.status, .sending)

        fixture.trips.markDeleted(trip.id)
        producer.stopSending(tripID: trip.id)
        XCTAssertEqual(uploader.cancelled, [clip.id])
        XCTAssertNil(producer.uploadProgress[clip.id])
        XCTAssertEqual(clip.status, .pending)
        XCTAssertFalse(producer.canCancelUpload(clip))

        // The file reached S3 before the cancel did.
        await finishUpload(of: clip, with: producer, .answered(statusCode: 200))
        clock += RetryPolicy.maxDelay
        await producer.resendDue()
        await producer.send(clip)
        XCTAssertTrue(produceRequests.isEmpty)
        XCTAssertEqual(uploader.started.count, 1)
        XCTAssertEqual(linkRequests.count, 1)
    }

    /// Launch marks the event failed while the system session goes on
    /// uploading, and the trip can be reported deleted before the upload's
    /// first progress report.
    func testAnUploadFromBeforeARelaunchStopsWhenItsTripIsDeleted() async {
        let trip = fixture.trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let clip = video(bytes: limit + 1)
        await makeProducer().trySend(clip)
        store.resetInterruptedSends()   // as at launch
        XCTAssertEqual(clip.status, .failed)

        let relaunched = makeProducer()
        fixture.trips.markDeleted(trip.id)
        relaunched.stopSending(tripID: trip.id)
        XCTAssertEqual(uploader.cancelled, [clip.id])
        XCTAssertTrue(uploader.running.isEmpty)

        // A report the session queued before the cancel, then the cancel itself.
        relaunched.uploadProgressed(eventID: clip.id, sent: 2_000_000, total: Int64(limit + 1))
        await finishUpload(of: clip, with: relaunched, .cancelled)
        XCTAssertNil(relaunched.uploadProgress[clip.id])
        XCTAssertEqual(clip.status, .failed)
        XCTAssertFalse(relaunched.canCancelUpload(clip))
        clock += RetryPolicy.maxDelay
        await relaunched.resendDue()
        XCTAssertEqual(uploader.started.count, 1)
        XCTAssertTrue(produceRequests.isEmpty)
    }

    func testDiscardingATripsDeletionRestartsItsUploads() async throws {
        let producer = makeProducer()
        fixture.trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let clip = video(bytes: limit + 1)
        await producer.trySend(clip)
        let trip = try XCTUnwrap(fixture.trips.endTrip())
        network.isOnline = false

        await producer.deleteTrip(trip.id)?.value
        XCTAssertEqual(uploader.cancelled, [clip.id])
        XCTAssertEqual(clip.status, .pending)

        store.delete(try XCTUnwrap(store.events(matching: [.pending]).first { $0.type == .tripDelete }))
        network.isOnline = true
        await producer.resendDue()
        XCTAssertEqual(uploader.started.map(\.eventID), [clip.id, clip.id])
        await finishUpload(of: clip, with: producer, .answered(statusCode: 200))
        XCTAssertEqual(clip.status, .sent)
        XCTAssertEqual(produceRequests.count, 1)
    }

    /// The uploader is asked for its running uploads first, and the event can
    /// be removed before it answers.
    func testAnEventRemovedAsItsUploadStartsAsksForNoLink() async {
        let producer = makeProducer()
        let clip = video(bytes: limit + 1)
        uploader.whileListing = { [store] in store.delete(clip) }
        await producer.trySend(clip)
        XCTAssertTrue(sent.isEmpty)
        XCTAssertTrue(uploader.started.isEmpty)
    }

    func testTheEventOfAFinishedUploadCannotBeCancelled() async {
        let producer = makeProducer()
        let clip = video(bytes: limit + 1)
        await producer.trySend(clip)
        produceStatus = 503
        var isOffered: Bool?
        duringProduce = { isOffered = producer.canCancelUpload(clip) }
        await finishUpload(of: clip, with: producer, .answered(statusCode: 200))
        XCTAssertEqual(isOffered, false, "the event is on its way without the file")
        XCTAssertFalse(producer.canCancelUpload(clip))
        XCTAssertFalse(producer.canCancelUpload(video(bytes: limit)))
    }

    // MARK: Progress

    func testProgressIsKeptWhileTheFileUploads() async {
        let producer = makeProducer()
        let clip = video(bytes: limit + 1)
        await producer.trySend(clip)
        XCTAssertEqual(producer.uploadProgress[clip.id], UploadProgress(sent: 0, total: Int64(limit + 1)))

        producer.uploadProgressed(eventID: clip.id, sent: 36_120_000, total: 86_000_000)
        XCTAssertEqual(producer.uploadProgress[clip.id]?.label, "Uploading 42% of 86 MB")

        await finishUpload(of: clip, with: producer, .answered(statusCode: 200))
        XCTAssertNil(producer.uploadProgress[clip.id])
    }

    func testProgressReportedAfterACancelLeavesTheEventCancelled() async {
        let producer = makeProducer()
        let clip = video(bytes: limit + 1)
        await producer.trySend(clip)
        producer.cancelUpload(clip)
        // A report the session queued before the cancel reached the task.
        producer.uploadProgressed(eventID: clip.id, sent: 3_000_000, total: Int64(limit + 1))
        XCTAssertEqual(clip.status, .failed)
        XCTAssertEqual(clip.lastError, EventProducer.uploadCancelledMessage)
        XCTAssertNil(producer.uploadProgress[clip.id])
    }

    // MARK: Settings

    func testTheUploadsURLSitsBesideTheProduceURL() {
        fixture.settings.produceURLString = "https://api.example.test/v1/produce?debug=1#top"
        XCTAssertEqual(fixture.settings.uploadsURL?.absoluteString, "https://api.example.test/v1/uploads")
        fixture.settings.produceURLString = ""
        XCTAssertNil(fixture.settings.uploadsURL)
    }
}

/// Records what the producer asks of the uploader.
@MainActor
private final class FakeUploader: AttachmentUploading {
    private(set) var started: [AttachmentUpload] = []
    private(set) var cancelled: [UUID] = []
    /// Events whose upload is under way, as the system session reports them.
    var running: Set<UUID> = []
    /// Runs while the running uploads are being listed.
    var whileListing: (() -> Void)?

    func start(_ upload: AttachmentUpload) throws {
        started.append(upload)
        running.insert(upload.eventID)
    }

    func activeEventIDs() async -> Set<UUID> {
        whileListing?()
        return running
    }

    func cancel(eventID: UUID) {
        cancelled.append(eventID)
        running.remove(eventID)
    }
}
