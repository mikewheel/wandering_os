import XCTest
@testable import BasicEventProducer

/// Automatic and manual sending against a scripted server.
@MainActor
final class EventProducerTests: XCTestCase {
    private var fixture: StoreFixture!
    private var clock = Date(timeIntervalSince1970: 1_000_000)
    private var network = NetworkStatus(isOnline: true, isExpensive: false)
    /// Status returned for a request, by its envelopes. Throwing means a network error.
    private var reply: ([[String: Any]]) throws -> Int = { _ in 202 }
    /// Body returned with each status.
    private var replyBody = "{}"
    /// Envelopes of every request, in order.
    private var requests: [[[String: Any]]] = []

    private var store: EventStore { fixture.store }

    override func setUp() async throws {
        fixture = try StoreFixture()
        fixture.settings.produceURLString = "https://example.test/v1/produce"
    }

    private func makeProducer() -> EventProducer {
        EventProducer(settings: fixture.settings, store: store,
                      network: { [unowned self] in network },
                      transport: { [unowned self] _, body, _ in try respond(to: body) },
                      now: { [unowned self] in clock })
    }

    /// A producer whose requests with a file wait in `held`, as iOS keeps them
    /// until the network returns.
    private func makeProducer(holding held: HeldUploads) -> EventProducer {
        EventProducer(settings: fixture.settings, store: store,
                      network: { [unowned self] in network },
                      transport: { [unowned self] _, body, fileOf in
                          if let fileOf { try await held.wait(fileOf) }
                          return try respond(to: body)
                      },
                      cancelRequest: { held.cancel($0) },
                      now: { [unowned self] in clock })
    }

    private func respond(to body: Data) throws -> (Data, URLResponse) {
        let envelopes = try Self.envelopes(in: body)
        requests.append(envelopes)
        return (Data(replyBody.utf8), HTTPURLResponse.stub(try reply(envelopes)))
    }

    /// The `event` or `events` part of a multipart body.
    private static func envelopes(in body: Data) throws -> [[String: Any]] {
        let parts = String(decoding: body, as: UTF8.self).components(separatedBy: "\r\n\r\n")
        let json = try XCTUnwrap(parts.dropFirst().first?.components(separatedBy: "\r\n").first)
        let object = try JSONSerialization.jsonObject(with: Data(json.utf8))
        if let batch = object as? [[String: Any]] { return batch }
        return [try XCTUnwrap(object as? [String: Any])]
    }

    private func sentTexts() -> [String] {
        requests.flatMap { $0 }.compactMap { $0["text"] as? String }
    }

    // MARK: Automatic passes

    func testAFailedEventGoesOutOnceItsBackoffEnds() async {
        let producer = makeProducer()
        let note = store.create(type: .note, text: "hello")
        reply = { _ in 503 }
        await producer.trySend(note)
        XCTAssertEqual(note.status, .failed)
        XCTAssertFalse(note.isRejected)

        reply = { _ in 202 }
        clock += RetryPolicy.maxDelay
        await producer.resendDue()
        XCTAssertEqual(note.status, .sent)
        XCTAssertEqual(requests.count, 2)
    }

    func testARefusedEventIsOnlySentAgainByHand() async {
        let producer = makeProducer()
        let note = store.create(type: .note, text: "too large")
        reply = { _ in 413 }
        await producer.trySend(note)
        XCTAssertTrue(note.isRejected)
        XCTAssertEqual(note.lastError, "HTTP 413")

        clock += RetryPolicy.maxDelay
        await producer.resendDue()
        XCTAssertEqual(requests.count, 1, "no automatic retry")
        XCTAssertEqual(note.status, .failed)

        reply = { _ in 202 }
        await producer.flushPending()
        XCTAssertEqual(note.status, .sent)
        XCTAssertFalse(note.isRejected)
    }

    func testNetworkErrorsRetry() async {
        let producer = makeProducer()
        let note = store.create(type: .note, text: "offline")
        reply = { _ in throw URLError(.notConnectedToInternet) }
        await producer.trySend(note)
        XCTAssertFalse(note.isRejected)

        network.isOnline = false
        clock += RetryPolicy.maxDelay
        await producer.resendDue()
        XCTAssertEqual(requests.count, 1, "nothing is tried while offline")

        network.isOnline = true
        reply = { _ in 202 }
        await producer.resendDue()
        XCTAssertEqual(note.status, .sent)
    }

    func testAutoSendOffLeavesEventsForSendAll() async {
        fixture.settings.autoSend = false
        let producer = makeProducer()
        let note = store.create(type: .note, text: "private")
        await producer.trySend(note)
        await producer.resendDue()
        XCTAssertEqual(note.status, .pending)
        XCTAssertNil(note.lastAttemptAt)

        await producer.flushPending()
        XCTAssertEqual(note.status, .sent)
    }

    func testSendAllIgnoresBackoff() async {
        let producer = makeProducer()
        let note = store.create(type: .note, text: "now")
        reply = { _ in 500 }
        await producer.trySend(note)
        reply = { _ in 202 }
        await producer.flushPending()
        XCTAssertEqual(note.status, .sent)
    }

    func testAnAutomaticPassStopsWhenTheServerIsDown() async {
        let producer = makeProducer()
        for index in 0..<5 { store.create(type: .note, text: "\(index)") }
        reply = { _ in 500 }
        await producer.resendDue()
        XCTAssertEqual(requests.count, 2)
        await producer.resendDue()
        XCTAssertEqual(requests.count, 2, "the whole queue waits")

        reply = { _ in 202 }
        clock += RetryPolicy.maxDelay
        await producer.resendDue()
        XCTAssertEqual(store.events(matching: [.sent]).count, 5)
    }

    /// The pauses between the passes grow. If they stayed short, the events'
    /// own delays would allow over 500 requests.
    func testAServerThatIsDownForAnHourGetsFewRequests() async {
        let producer = makeProducer()
        for index in 0..<20 { store.create(type: .note, text: "\(index)") }
        reply = { _ in 503 }
        for _ in 0..<720 {
            await producer.resendDue()
            clock += 5
        }
        XCTAssertLessThan(requests.count, 150)
    }

    /// Without an answer, with a refused token or at the server's limit for
    /// requests, the rest would fail too.
    func testAnAutomaticPassStopsAtAFailureThatConcernsEveryRequest() async {
        let producer = makeProducer()
        for index in 0..<3 { store.create(type: .note, text: "\(index)") }
        for status in [nil, 401, 403, 429] {
            requests = []
            reply = { _ in
                guard let status else { throw URLError(.networkConnectionLost) }
                return status
            }
            await producer.resendDue()
            XCTAssertEqual(requests.count, 1, status.map { "HTTP \($0)" } ?? "no answer")
            clock += RetryPolicy.maxDelay
        }
    }

    /// Edits lead every pass, so one that the server fails each time would keep
    /// everything else waiting.
    func testARequestThatTheServerKeepsFailingHoldsBackNoOther() async throws {
        let producer = makeProducer()
        let edit = try XCTUnwrap(store.edit(fixture.attempted(.note, text: "Old"), text: "New"))
        let note = store.create(type: .note, text: "Behind it")
        reply = { $0.first?["type"] as? String == "event_edit" ? 500 : 202 }
        await producer.resendDue()
        XCTAssertEqual(note.status, .sent)

        clock += RetryPolicy.maxDelay
        await producer.resendDue()
        XCTAssertEqual(edit.attemptCount, 2, "tried again, alone")
        let later = store.create(type: .note, text: "Later")
        await producer.resendDue()
        XCTAssertEqual(later.status, .sent, "the edit alone waits")
        XCTAssertEqual(edit.status, .failed)
    }

    /// Deleting a tracking session queues a deletion for each of its fixes.
    func testManyDeletionsThatTheServerKeepsFailingHoldBackNoOther() async {
        let producer = makeProducer()
        store.deleteEverywhere((0..<50).map { _ in fixture.attempted(.locationStream) })
        let fix = store.create(type: .locationStream)
        let note = store.create(type: .note, text: "Behind them")
        reply = { $0.contains { $0["type"] as? String == "event_delete" } ? 500 : 202 }
        await producer.resendDue()
        XCTAssertEqual(requests.map(\.count), [20, 1, 1, 20, 10])
        XCTAssertEqual([fix.status, note.status], [.sent, .sent])
    }

    /// Also after three failures, when the edit goes alone.
    func testCapturesThatTheServerKeepsFailingHoldBackNoEdit() async throws {
        let producer = makeProducer()
        let edit = try XCTUnwrap(store.edit(fixture.attempted(.note, text: "Old"), text: "New"))
        reply = { _ in 503 }
        for _ in 0..<3 {
            await producer.resendDue()
            clock += RetryPolicy.maxDelay
        }
        requests = []
        for index in 0..<3 { store.create(type: .note, text: "\(index)") }
        reply = { $0.first?["type"] as? String == "event_edit" ? 202 : 503 }
        await producer.resendDue()
        XCTAssertEqual(edit.status, .sent)
        XCTAssertEqual(sentTexts(), ["New", "0", "1"])
    }

    /// A pass can be busy for minutes, and what the owner took back is not to wait that long.
    func testChangesMadeDuringAPassGoAheadOfTheRestOfIt() async {
        let producer = makeProducer()
        let old = fixture.attempted(.note, text: "Old")
        let gone = fixture.attempted(.note, text: "Gone")
        route(points: 20)
        for text in ["First", "Second", "Third"] { store.create(type: .note, text: text) }
        reply = { [unowned self] _ in
            switch requests.count {
            case 1:
                store.edit(old, text: "New")
                store.deleteEverywhere([gone])
            case 3: store.edit(old, text: "Newer")
            default: break
            }
            return 202
        }
        await producer.resendDue()
        XCTAssertEqual(sequence, ["note 1", "event_edit 2", "note 1", "event_edit 1", "note 1", "route 20"])
        XCTAssertEqual(requests[1].compactMap { $0["type"] as? String }, ["event_edit", "event_delete"])
    }

    /// Every delay is over by the next request.
    func testAPassTriesAnEditThatTheServerKeepsFailingOnce() async {
        let producer = makeProducer()
        let old = fixture.attempted(.note, text: "Old")
        for text in ["First", "Second", "Third"] { store.create(type: .note, text: text) }
        reply = { [unowned self] envelopes in
            clock += RetryPolicy.maxDelay
            if requests.count == 1 { store.edit(old, text: "New") }
            // Ends a pass that would go on without end.
            if requests.count == 20 { fixture.settings.autoSend = false }
            return envelopes.first?["type"] as? String == "event_edit" ? 503 : 202
        }
        await producer.flushPending()
        XCTAssertEqual(sequence, ["note 1", "event_edit 1", "note 1", "note 1"])
    }

    /// The server may fail every edit, and the second error in a row ends the pass.
    func testCapturesGoBetweenAFailedEditAndOneMadeMeanwhile() async {
        let producer = makeProducer()
        let old = fixture.attempted(.note, text: "Old")
        store.edit(old, text: "New")
        for text in ["First", "Second"] { store.create(type: .note, text: text) }
        reply = { [unowned self] envelopes in
            if requests.count == 1 { store.edit(old, text: "Newer") }
            return envelopes.first?["type"] as? String == "event_edit" ? 503 : 202
        }
        await producer.resendDue()
        XCTAssertEqual(sentTexts(), ["New", "First", "Second", "Newer"])
    }

    func testWithAutoSendOffAnEditMadeDuringSendAllWaits() async throws {
        fixture.settings.autoSend = false
        let producer = makeProducer()
        let old = fixture.attempted(.note, text: "Old")
        for text in ["First", "Second"] { store.create(type: .note, text: text) }
        var edit: Event?
        reply = { [unowned self] _ in
            if requests.count == 1 { edit = store.edit(old, text: "New") }
            return 202
        }
        await producer.flushPending()
        XCTAssertEqual(sentTexts(), ["First", "Second"])
        XCTAssertEqual(try XCTUnwrap(edit).status, .pending)
    }

    func testServerErrorsBetweenSuccessesDoNotStopAPass() async {
        let producer = makeProducer()
        let notes = (0..<6).map { store.create(type: .note, text: $0.isMultiple(of: 2) ? "bad" : "good") }
        reply = { $0.first?["text"] as? String == "bad" ? 500 : 202 }
        await producer.resendDue()
        XCTAssertEqual(notes.map(\.status), [.failed, .sent, .failed, .sent, .failed, .sent])
    }

    /// An event removed or cancelled while the pass runs says nothing about the server.
    func testAnEventLeftOutBetweenTwoServerErrorsDoesNotHideThem() async {
        let producer = makeProducer()
        let notes = (0..<4).map { store.create(type: .note, text: "\($0)") }
        reply = { [unowned self] _ in
            if requests.count == 1 { store.delete(notes[1]) }
            return 503
        }
        await producer.resendDue()
        XCTAssertEqual(sentTexts(), ["0", "2"])
    }

    func testOneRefusedEventDoesNotStopAPass() async {
        let producer = makeProducer()
        let bad = store.create(type: .note, text: "bad")
        let good = store.create(type: .note, text: "good")
        reply = { $0.first?["text"] as? String == "bad" ? 400 : 202 }
        await producer.resendDue()
        XCTAssertTrue(bad.isRejected)
        XCTAssertEqual(good.status, .sent)
    }

    // MARK: Captures that do not wait for the server

    func testSubmitReturnsBeforeTheServerAnswers() async {
        // The background session holds an offline attachment like this until the network returns.
        var answer: CheckedContinuation<Void, Never>?
        let producer = EventProducer(settings: fixture.settings, store: store,
                                     network: { [unowned self] in network },
                                     transport: { _, _, _ in
                                         await withCheckedContinuation { answer = $0 }
                                         return (Data("{}".utf8), HTTPURLResponse.stub(202))
                                     },
                                     now: { [unowned self] in clock })
        let photo = store.create(type: .photo)

        let upload = producer.submit(photo)
        XCTAssertEqual(photo.status, .pending, "saved, and nothing awaited yet")
        for _ in 0..<1_000 where answer == nil { await Task.yield() }
        XCTAssertEqual(photo.status, .sending, "the upload is under way and the caller is free")

        answer?.resume()
        await upload.value
        XCTAssertEqual(photo.status, .sent)
    }

    func testSubmitLeavesEventsPendingWithAutoSendOff() async {
        fixture.settings.autoSend = false
        let producer = makeProducer()
        let note = store.create(type: .note, text: "private")
        await producer.submit(note).value
        XCTAssertEqual(note.status, .pending)
        XCTAssertEqual(requests.count, 0)
    }

    func testSubmitAsksForTimeToFinish() async {
        let producer = makeProducer()
        var covered: [(name: String, work: Task<Void, Never>)] = []
        producer.keepAwake = { covered.append(($0, $1)) }

        let upload = producer.submit(store.create(type: .note, text: "hello"))
        XCTAssertEqual(covered.map(\.name), ["Send event"])
        XCTAssertEqual(covered.first?.work, upload, "the time is asked for the send itself")
        await upload.value
    }

    // MARK: Cancelling a photo that waits for the network

    private func makePhoto(_ text: String = "Photo") -> Event {
        store.create(type: .photo, text: text, blob: (Data("jpeg".utf8), "image/jpeg", "jpg"))
    }

    /// Photos that were being sent when the app ended, as the next launch finds them.
    private func makeInterruptedPhotos(_ texts: String...) -> [Event] {
        let photos = texts.map(makePhoto)
        for photo in photos { photo.status = .sending }
        store.save()
        store.resetInterruptedSends()
        return photos
    }

    /// Gives the app the time to start a request with a file. Returns the
    /// events whose files are on their way.
    private func filesOnTheirWay(in held: HeldUploads) async -> Set<UUID> {
        for _ in 0..<1_000 where held.eventIDs.isEmpty { await Task.yield() }
        return held.eventIDs
    }

    func testAPhotoThatWaitsForTheNetworkCanBeCancelled() async {
        let held = HeldUploads()
        let producer = makeProducer(holding: held)
        let photo = makePhoto()
        store.create(type: .note, text: "Note")
        XCTAssertFalse(producer.canCancelUpload(photo), "nothing is being sent yet")
        let pass = Task { await producer.resendDue() }
        await waitUntil("the photo waits for the network") { held.eventIDs == [photo.id] }
        XCTAssertTrue(producer.canCancelUpload(photo))

        producer.cancelUpload(photo)

        XCTAssertEqual(held.eventIDs, [])
        await pass.value
        XCTAssertEqual(sentTexts(), ["Note"], "the pass goes on")
        XCTAssertEqual(photo.status, .failed)
        XCTAssertEqual(photo.lastError, EventProducer.uploadCancelledMessage)
        XCTAssertFalse(producer.canCancelUpload(photo))
        clock += RetryPolicy.maxDelay
        await producer.resendDue()
        XCTAssertEqual(sentTexts(), ["Note"], "it waits for a tap on Send")

        let send = Task { await producer.send(photo) }
        await waitUntil("the photo waits for the network again") { held.eventIDs == [photo.id] }
        held.networkReturns()
        await send.value
        XCTAssertEqual(sentTexts(), ["Note", "Photo"])
        XCTAssertEqual(photo.status, .sent)
    }

    /// Launch marks the event failed, while iOS goes on holding the request.
    func testAPhotoFromBeforeARelaunchCanBeCancelled() async {
        let held = HeldUploads()
        let photo = makePhoto()
        let upload = makeProducer(holding: held).submit(photo)
        await waitUntil("the photo waits for the network") { held.eventIDs == [photo.id] }
        store.resetInterruptedSends()   // as at launch

        let relaunched = makeProducer(holding: held)
        XCTAssertTrue(relaunched.canCancelUpload(photo))
        relaunched.cancelUpload(photo)

        XCTAssertEqual(held.eventIDs, [])
        await upload.value
        XCTAssertFalse(relaunched.canCancelUpload(photo))
        clock += RetryPolicy.maxDelay
        await relaunched.resendDue()
        XCTAssertEqual(requests.count, 0, "it waits for a tap on Send")
    }

    func testAnAutomaticPassLeavesOutAPhotoCancelledBeforeItsTurn() async {
        await cancelBeforeItsTurn(in: { await $0.resendDue() }, sendingItWith: { await $0.send($1) })
    }

    func testSendAllLeavesOutAPhotoCancelledBeforeItsTurn() async {
        await cancelBeforeItsTurn(in: { await $0.flushPending() }, sendingItWith: { producer, _ in await producer.flushPending() })
    }

    /// A pass makes its list once and waits for each answer, so it can hold a
    /// photo for minutes before its turn.
    private func cancelBeforeItsTurn(in pass: @escaping (EventProducer) async -> Void,
                                     sendingItWith tap: @escaping (EventProducer, Event) async -> Void) async {
        let held = HeldUploads()
        let producer = makeProducer(holding: held)
        let photos = makeInterruptedPhotos("First", "Second")
        let running = Task { await pass(producer) }
        await waitUntil("the first photo is on its way") { held.eventIDs == [photos[0].id] }
        XCTAssertTrue(producer.canCancelUpload(photos[1]))

        producer.cancelUpload(photos[1])
        held.networkReturns()
        let onTheirWay = await filesOnTheirWay(in: held)
        XCTAssertEqual(onTheirWay, [])
        held.networkReturns()
        await running.value
        XCTAssertEqual(sentTexts(), ["First"])
        XCTAssertEqual(photos.map(\.status), [.sent, .failed])
        XCTAssertEqual(photos[1].lastError, EventProducer.uploadCancelledMessage)

        let sending = Task { await tap(producer, photos[1]) }
        await waitUntil("the tap sends it") { held.eventIDs == [photos[1].id] }
        held.networkReturns()
        await sending.value
        XCTAssertEqual(photos[1].status, .sent)
    }

    /// A tap on Send first waits for the answer to the fixes that tracking
    /// holds. The photo still reads "Interrupted" then, with its button.
    func testACancelStopsASendThatWaitsForTheFixes() async {
        let held = HeldUploads()
        let producer = makeProducer(holding: held)
        let photo = makeInterruptedPhotos("Photo")[0]
        var fixes: CheckedContinuation<Void, Never>?
        producer.flushBufferedFixes = { await withCheckedContinuation { fixes = $0 } }
        let send = Task { await producer.send(photo) }
        await waitUntil("Send waits for the fixes") { fixes != nil }
        XCTAssertTrue(producer.canCancelUpload(photo))

        producer.cancelUpload(photo)
        fixes?.resume()
        let onTheirWay = await filesOnTheirWay(in: held)
        XCTAssertEqual(onTheirWay, [])
        held.networkReturns()
        await send.value
        XCTAssertEqual(photo.status, .failed)
    }

    /// A pass can send a new photo while the photo's own send waits for the
    /// answer to the fixes.
    func testACancelStopsANewPhotosOwnSendToo() async {
        let held = HeldUploads()
        let producer = makeProducer(holding: held)
        var fixes: CheckedContinuation<Void, Never>?
        producer.flushBufferedFixes = {
            producer.flushBufferedFixes = nil   // they are on their way, so the pass finds none
            await withCheckedContinuation { fixes = $0 }
        }
        let photo = makePhoto()
        let upload = producer.submit(photo)
        await waitUntil("the photo waits for the fixes") { fixes != nil }
        let pass = Task { await producer.resendDue() }
        await waitUntil("the pass sends the photo") { held.eventIDs == [photo.id] }

        producer.cancelUpload(photo)
        await pass.value
        fixes?.resume()
        let onTheirWay = await filesOnTheirWay(in: held)
        XCTAssertEqual(onTheirWay, [])
        held.networkReturns()
        await upload.value
        XCTAssertEqual(photo.status, .failed)
        XCTAssertEqual(requests.count, 0)
    }

    func testANoteOnItsWayOffersNoCancel() async {
        let producer = makeProducer()
        let note = store.create(type: .note, text: "Note")
        var isOffered: Bool?
        reply = { _ in
            isOffered = producer.canCancelUpload(note)
            return 202
        }
        await producer.trySend(note)
        XCTAssertEqual(isOffered, false)
    }

    /// The server has the photo, and the cancel cuts off its answer. The server
    /// knows a repeat by its id.
    func testAPhotoCancelledAfterItReachedTheServerKeepsItsID() async {
        let held = HeldUploads()
        let producer = EventProducer(settings: fixture.settings, store: store,
                                     network: { [unowned self] in network },
                                     transport: { [unowned self] _, body, fileOf in
                                         let answer = try respond(to: body)
                                         try await held.wait(XCTUnwrap(fileOf))
                                         return answer
                                     },
                                     cancelRequest: { held.cancel($0) },
                                     now: { [unowned self] in clock })
        let photo = makePhoto()
        let first = producer.submit(photo)
        await waitUntil("the server has the photo") { held.eventIDs == [photo.id] }
        producer.cancelUpload(photo)
        await first.value
        XCTAssertEqual(photo.status, .failed)

        let second = Task { await producer.send(photo) }
        await waitUntil("the server has the photo again") { held.eventIDs == [photo.id] }
        held.networkReturns()
        await second.value
        XCTAssertEqual(requests.flatMap { $0 }.map { $0["eventId"] as? String }, [photo.wireID, photo.wireID])
        XCTAssertEqual(photo.status, .sent)
    }

    /// The system reports the end of a cancelled request a moment later. Until
    /// then the server's answer can still arrive, and the owner can tap Send.
    func testTheEndOfACancelledRequest() async {
        var answers: [CheckedContinuation<Int, Error>] = []
        let producer = EventProducer(settings: fixture.settings, store: store,
                                     network: { [unowned self] in network },
                                     transport: { _, _, _ in
                                         let status = try await withCheckedThrowingContinuation { answers.append($0) }
                                         return (Data("{}".utf8), HTTPURLResponse.stub(status))
                                     },
                                     cancelRequest: { _ in },
                                     now: { [unowned self] in clock })
        let answered = makePhoto()
        let only = producer.submit(answered)
        await waitUntil("the first photo is on its way") { answers.count == 1 }
        producer.cancelUpload(answered)
        answers[0].resume(returning: 202)
        await only.value
        XCTAssertEqual(answered.status, .sent)
        XCTAssertFalse(answered.isRejected, "its screen would say that the server refused it")

        let resent = makePhoto()
        let first = producer.submit(resent)
        await waitUntil("the second photo is on its way") { answers.count == 2 }
        producer.cancelUpload(resent)
        let second = Task { await producer.send(resent) }
        await waitUntil("the second photo is on its way again") { answers.count == 3 }
        answers[1].resume(throwing: URLError(.cancelled))
        await first.value
        XCTAssertEqual(resent.status, .sending, "the new request goes on")
        XCTAssertTrue(producer.canCancelUpload(resent))
        answers[2].resume(returning: 202)
        await second.value
        XCTAssertEqual(resent.status, .sent)
    }

    /// The end of a cancelled request leaves the request that followed it in
    /// reach of the button.
    func testTheRequestAfterACancelledOneCanBeCancelledToo() async {
        var answers: [CheckedContinuation<Void, Never>] = []
        var wereCancelled: [Bool] = []
        let producer = EventProducer(settings: fixture.settings, store: store,
                                     network: { [unowned self] in network },
                                     transport: { _, _, _ in
                                         await withCheckedContinuation { answers.append($0) }
                                         wereCancelled.append(Task.isCancelled)
                                         throw URLError(.cancelled)
                                     },
                                     cancelRequest: { _ in },
                                     now: { [unowned self] in clock })
        let photo = makePhoto()
        let first = producer.submit(photo)
        await waitUntil("the photo is on its way") { answers.count == 1 }
        producer.cancelUpload(photo)
        let second = Task { await producer.send(photo) }
        await waitUntil("the photo is on its way again") { answers.count == 2 }
        answers[0].resume()
        await first.value

        producer.cancelUpload(photo)
        answers[1].resume()
        await second.value
        XCTAssertEqual(wereCancelled, [true, true])
        XCTAssertEqual(photo.lastError, EventProducer.uploadCancelledMessage)
    }

    // MARK: Batches

    func testOneBadFixDoesNotHoldBackItsBatch() async {
        let producer = makeProducer()
        let fixes = (0..<3).map { index in
            store.create(type: .locationStream, metadata: ["index": .int(index)])
        }
        func isBad(_ envelope: [String: Any]) -> Bool { (envelope["meta"] as? [String: Any])?["index"] as? Int == 1 }
        reply = { $0.contains(where: isBad) ? 400 : 202 }

        await producer.trySendBatch(fixes)

        XCTAssertEqual(fixes.map(\.status), [.sent, .failed, .sent])
        XCTAssertEqual(fixes.map(\.isRejected), [false, true, false])
    }

    /// The events of a refused batch go out one by one, under the rule for a pass.
    func testAServerErrorAmongTheEventsOfARefusedBatch() async {
        let producer = makeProducer()
        func index(_ envelope: [String: Any]?) -> Int? { (envelope?["meta"] as? [String: Any])?["index"] as? Int }
        let fixes = (0..<4).map { store.create(type: .locationStream, metadata: ["index": .int($0)]) }
        reply = { batch in
            guard batch.count == 1 else { return 400 }
            return [0: 400, 1: 500][index(batch.first)] ?? 202
        }
        await producer.trySendBatch(fixes)
        XCTAssertEqual(fixes.map(\.status), [.failed, .failed, .sent, .sent])
        XCTAssertEqual(fixes.map(\.isRejected), [true, false, false, false])

        requests = []
        reply = { $0.count == 1 ? 500 : 400 }
        await producer.trySendBatch((0..<4).map { _ in store.create(type: .locationStream) })
        XCTAssertEqual(requests.map(\.count), [4, 1, 1], "the server went down meanwhile")
    }

    func testARefusedBatchThatMeetsADeadServerEndsThePass() async {
        let producer = makeProducer()
        for index in 0..<3 { store.edit(fixture.attempted(.note, text: "Old"), text: "\(index)") }
        store.create(type: .note, text: "Behind them")
        reply = { $0.count > 1 ? 400 : 503 }
        await producer.resendDue()
        XCTAssertEqual(requests.map(\.count), [3, 1, 1])
    }

    /// The answers to the events of a refused batch count for the pass like any other.
    func testAServerErrorAtTheEndOfARefusedBatchCounts() async {
        let producer = makeProducer()
        for text in ["First", "Second"] { store.edit(fixture.attempted(.note, text: "Old"), text: text) }
        for text in ["Third", "Fourth"] { store.create(type: .note, text: text) }
        reply = { batch in
            if batch.count > 1 { return 400 }
            return batch[0]["text"] as? String == "First" ? 202 : 503
        }
        await producer.resendDue()
        XCTAssertEqual(sentTexts(), ["First", "Second", "First", "Second", "Third"])
    }

    /// The server answers a batch as a whole, so an edit that it fails each time
    /// would keep the deletion beside it on the phone.
    func testAnEditThatTheServerKeepsFailingLeavesItsBatch() async throws {
        let producer = makeProducer()
        let edit = try XCTUnwrap(store.edit(fixture.attempted(.note, text: "Old"), text: "New"))
        let deletion = try XCTUnwrap(store.deleteEverywhere([fixture.attempted(.note, text: "Gone")]).first)
        reply = { $0.contains { $0["type"] as? String == "event_edit" } ? 500 : 202 }
        for _ in 0..<4 {
            await producer.resendDue()
            clock += RetryPolicy.maxDelay
        }
        XCTAssertEqual(requests.map(\.count), [2, 2, 2, 1, 1])
        XCTAssertEqual([edit.status, deletion.status], [.failed, .sent])
    }

    func testAFailedBatchGoesOutTogetherAgain() async {
        let producer = makeProducer()
        let fixes = (0..<3).map { _ in store.create(type: .locationStream) }
        reply = { _ in 503 }
        await producer.trySendBatch(fixes)
        reply = { _ in 202 }
        clock += RetryPolicy.maxDelay
        await producer.resendDue()
        XCTAssertEqual(requests.map(\.count), [3, 3])
    }

    func testAutomaticPassesLeaveHeldEventsAlone() async {
        let producer = makeProducer()
        let marker = store.create(type: .tripEnd)
        producer.hold(marker.id)
        await producer.resendDue()
        XCTAssertEqual(requests.count, 0)
        XCTAssertEqual(marker.status, .pending)

        producer.release(marker.id)
        await producer.resendDue()
        XCTAssertEqual(marker.status, .sent)
    }

    func testSendAllSendsHeldEventsToo() async {
        let producer = makeProducer()
        let marker = store.create(type: .tripPause)
        producer.hold(marker.id)
        await producer.flushPending()
        XCTAssertEqual(marker.status, .sent)
    }

    func testAutomaticPassesLeaveBufferedFixesAlone() async {
        let producer = makeProducer()
        let buffered = store.create(type: .locationStream)
        producer.bufferedFixIDs = { [buffered.id] }
        await producer.resendDue()
        XCTAssertEqual(requests.count, 0)
        XCTAssertEqual(buffered.status, .pending)
    }

    // MARK: The route of a workout

    /// Points of a route as the import stores them, older than everything else.
    @discardableResult
    private func route(points count: Int) -> [Event] {
        store.savingOnce {
            (0..<count).map { index in
                store.create(type: .locationStream, createdAt: clock + Double(index),
                             metadata: ["latitude": .double(35), "source": "apple_watch"], capturedHere: false)
            }
        }
    }

    private static func isOfARoute(_ envelopes: [[String: Any]]) -> Bool {
        envelopes.contains { ($0["meta"] as? [String: Any])?["source"] as? String == "apple_watch" }
    }

    func testEverythingElseThatWaitsGoesBeforeARoute() async {
        let producer = makeProducer()
        let points = route(points: 300)
        store.edit(fixture.attempted(.note, text: "Old"), text: "New")
        store.create(type: .locationStream)
        store.create(type: .workout, text: "Ride")
        store.create(type: .note, text: "Tea house")
        store.create(type: .photo, blob: (Data("jpeg".utf8), "image/jpeg", "jpg"))

        await producer.resendDue()

        XCTAssertEqual(requests.map { $0.map { $0["type"] as? String } },
                       [["event_edit"], ["location_stream"], ["workout"], ["note"], ["photo"]]
                           + Array(repeating: Array(repeating: "location_stream", count: 20), count: 15))
        XCTAssertEqual(requests.map(Self.isOfARoute), Array(repeating: false, count: 5) + Array(repeating: true, count: 15))
        XCTAssertEqual(Set(points.map(\.status)), [.sent])
    }

    func testARouteThatTheServerKeepsFailingHoldsNothingBack() async {
        let producer = makeProducer()
        let points = route(points: 60)
        reply = { Self.isOfARoute($0) ? 503 : 202 }
        for text in ["First", "Second", "Third"] {
            let note = store.create(type: .note, text: text)
            await producer.resendDue()
            XCTAssertEqual(note.status, .sent, text)
            clock += RetryPolicy.maxDelay
        }

        reply = { _ in 202 }
        await producer.resendDue()
        XCTAssertEqual(Set(points.map(\.status)), [.sent])
    }

    /// What each request carried: "route" for points of one, else the type of its first event, and how many.
    private var sequence: [String] {
        requests.map { (Self.isOfARoute($0) ? "route" : $0.first?["type"] as? String ?? "") + " \($0.count)" }
    }

    /// 45 deletions, as a deleted tracking session leaves them, go out in three batches.
    private func deleteATrackingSession() {
        store.deleteEverywhere((0..<45).map { _ in fixture.attempted(.locationStream) })
    }

    func testTheOtherDeletionsGoBeforeARouteAfterAServerErrorOnOne() async {
        let producer = makeProducer()
        route(points: 60)
        deleteATrackingSession()
        store.create(type: .note, text: "Tea house")
        reply = { [unowned self] _ in requests.count == 1 ? 500 : 202 }
        await producer.resendDue()
        XCTAssertEqual(sequence, ["event_delete 20", "note 1", "event_delete 20", "event_delete 5",
                                  "route 20", "route 20", "route 20"])
    }

    /// Two server errors in a row end a pass, so a part of the route goes in between.
    func testOneRequestOfARouteFollowsAServerErrorOnADeletionWhenNoCaptureWaits() async {
        let producer = makeProducer()
        route(points: 60)
        deleteATrackingSession()
        reply = { [unowned self] _ in requests.count == 1 ? 500 : 202 }
        await producer.resendDue()
        XCTAssertEqual(sequence, ["event_delete 20", "route 20", "event_delete 20", "event_delete 5",
                                  "route 20", "route 20"])
    }

    func testDeletionsThatTheServerKeepsFailingHoldBackNoRoute() async {
        let producer = makeProducer()
        let points = route(points: 60)
        deleteATrackingSession()
        let note = store.create(type: .note, text: "Tea house")
        reply = { $0.contains { $0["type"] as? String == "event_delete" } ? 500 : 202 }
        await producer.resendDue()
        XCTAssertEqual(note.status, .sent)
        XCTAssertEqual(Set(points.map(\.status)), [.sent])
    }

    /// A pass that sends a route can be busy for a minute on a slow network.
    func testACaptureGoesOutWhileARouteIsOnItsWay() async {
        var answer: CheckedContinuation<Void, Never>?
        let producer = EventProducer(settings: fixture.settings, store: store,
                                     network: { [unowned self] in network },
                                     transport: { [unowned self] _, body, _ in
                                         if answer == nil { await withCheckedContinuation { answer = $0 } }
                                         return try respond(to: body)
                                     },
                                     now: { [unowned self] in clock })
        let points = route(points: 40)
        let pass = Task { await producer.resendDue() }
        await waitUntil("the route is on its way") { answer != nil }

        let note = store.create(type: .note, text: "Tea house")
        let photo = store.create(type: .photo, blob: (Data("jpeg".utf8), "image/jpeg", "jpg"))
        await producer.trySend(note)
        await producer.trySend(photo)
        XCTAssertEqual([note.status, photo.status], [.sent, .sent])
        XCTAssertEqual(points.first?.status, .sending)

        answer?.resume()
        await pass.value
        XCTAssertEqual(Set(points.map(\.status)), [.sent])
    }

    // MARK: Edits, deletions and events removed mid-flight

    func testQueuedDeletionsGoOutAsBatches() async {
        let producer = makeProducer()
        let fixes = (0..<25).map { _ in fixture.attempted(.locationStream) }
        store.deleteEverywhere(fixes)
        await producer.resendDue()
        XCTAssertEqual(requests.map(\.count), [20, 5])
        XCTAssertEqual(Set(requests.flatMap { $0 }.compactMap { $0["type"] as? String }), ["event_delete"])
    }

    func testDeletingAnEventDuringItsUploadIsSafe() async {
        let producer = makeProducer()
        let note = store.create(type: .note, text: "going")
        let noteId = note.id
        reply = { [store] _ in
            if let target = store.event(withId: noteId) { store.deleteEverywhere([target]) }
            return 202
        }
        await producer.trySend(note)
        XCTAssertNil(store.event(withId: noteId))
        let queued = store.events(matching: [.pending])
        XCTAssertEqual(queued.map(\.type), [.eventDelete])

        reply = { _ in 202 }
        await producer.resendDue()
        XCTAssertEqual(queued.map(\.status), [.sent])
    }

    /// iOS keeps a request that carries a file until the network returns, so
    /// the photo would be published after the owner had removed it.
    func testRemovingAnEventCancelsAnUploadThatWaitsForTheNetwork() async {
        let held = HeldUploads()
        let producer = makeProducer(holding: held)
        store.onRemove = { producer.stopUpload(of: $0) }
        let photo = makePhoto()
        let note = store.create(type: .note, text: "Note")
        let pass = Task { await producer.resendDue() }
        await waitUntil("the photo waits for the network") { held.eventIDs == [photo.id] }

        store.delete(photo)

        XCTAssertEqual(held.eventIDs, [])
        held.networkReturns()
        await pass.value
        XCTAssertEqual(sentTexts(), ["Note"], "the pass goes on")
        XCTAssertEqual(note.status, .sent)
    }

    /// The app checks a new time against the trip first; when the server still
    /// refuses, the queued edit keeps its reason for the detail screen.
    func testARefusedMoveKeepsTheServersReason() async throws {
        let producer = makeProducer()
        let note = fixture.attempted(.note, text: "Lunch")
        let edit = try XCTUnwrap(store.revise(note, EventChanges(createdAt: note.createdAt - 60), zones: ZoneFilter(zones: [])))
        let reason = "meta.newCreatedAt is before the trip, which started at 2026-06-21T00:00:00.000Z"
        reply = { _ in 400 }
        replyBody = #"{"error":"\#(reason)"}"#

        await producer.resendDue()

        XCTAssertEqual(requests.flatMap { $0 }.compactMap { $0["type"] as? String }, ["event_edit"])
        XCTAssertEqual(edit.status, .failed)
        XCTAssertTrue(edit.isRejected, "not resent on its own")
        XCTAssertEqual(edit.lastError, reason)
    }

    func testAnEventAlreadySentIsNotSentAgain() async {
        let producer = makeProducer()
        let note = store.create(type: .note, text: "once")
        await producer.resendDue()
        await producer.trySend(note)
        XCTAssertEqual(sentTexts(), ["once"])
    }

    // MARK: Trips deleted on another device

    func testNothingOfADeletedTripIsSent() async throws {
        let producer = makeProducer()
        let trip = fixture.trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let note = store.create(type: .note, text: "pending")
        let photo = fixture.attempted(.photo, text: "failed", status: .failed)
        let fixes = [store.create(type: .locationStream), store.create(type: .locationStream)]
        let edit = try XCTUnwrap(store.edit(fixture.attempted(.note, text: "Old"), text: "New"))
        fixture.trips.markDeleted(trip.id)
        let untripped = store.create(type: .note, text: "untripped")

        await producer.trySend(note)
        await producer.send(photo)
        await producer.trySendBatch(fixes)
        clock += RetryPolicy.maxDelay
        await producer.resendDue()
        XCTAssertEqual(sentTexts(), ["untripped"])
        XCTAssertEqual(untripped.status, .sent)

        await producer.flushPending()
        XCTAssertEqual(producer.lastFlushSummary, "Nothing to send")
        XCTAssertEqual(requests.count, 1)
        XCTAssertEqual(([note, photo] + fixes + [edit]).map(\.status),
                       [.pending, .failed, .pending, .pending, .pending])
    }

    func testAPassStopsSendingATripDeletedWhileItRuns() async {
        let producer = makeProducer()
        let trip = fixture.trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let first = store.create(type: .note, text: "first")
        let second = store.create(type: .note, text: "second")
        reply = { [trips = fixture.trips] _ in
            trips.markDeleted(trip.id)
            return 202
        }
        await producer.flushPending()
        XCTAssertEqual(sentTexts(), ["first"])
        XCTAssertEqual([first.status, second.status], [.sent, .pending])
    }

    // MARK: Wi-Fi only

    func testLargeAttachmentsWaitForWiFi() async {
        fixture.settings.wifiOnlyLargeAttachments = true
        network.isExpensive = true
        let producer = makeProducer()
        let video = store.create(type: .video)
        video.blobByteCount = ResendPolicy.wifiOnlyThresholdBytes + 1
        await producer.trySend(video)
        XCTAssertEqual(video.status, .pending)
        XCTAssertNil(video.lastAttemptAt)

        network.isExpensive = false
        await producer.resendDue()
        XCTAssertEqual(video.status, .sent)
    }

    func testACancelledPhotoSentOnCellularGoesOutOnWiFi() async {
        await cancelThenSendOnCellular { await $0.send($1) }
    }

    func testSendAllOnCellularSendsACancelledPhotoOnWiFi() async {
        await cancelThenSendOnCellular { producer, _ in await producer.flushPending() }
    }

    /// After a cancel only a tap sends the photo. A tap without Wi-Fi asks for
    /// it to go out on Wi-Fi.
    private func cancelThenSendOnCellular(with tap: (EventProducer, Event) async -> Void) async {
        fixture.settings.wifiOnlyLargeAttachments = true
        let held = HeldUploads()
        let producer = makeProducer(holding: held)
        let photo = makePhoto()
        photo.blobByteCount = ResendPolicy.wifiOnlyThresholdBytes + 1
        let upload = producer.submit(photo)
        await waitUntil("the photo is on its way") { held.eventIDs == [photo.id] }
        network.isExpensive = true
        producer.cancelUpload(photo)
        await upload.value

        await tap(producer, photo)
        XCTAssertEqual(photo.status, .pending)
        XCTAssertFalse(photo.isRejected, "its screen would say that the server refused it")

        network.isExpensive = false
        let pass = Task { await producer.resendDue() }
        await waitUntil("the photo goes out on Wi-Fi") { held.eventIDs == [photo.id] }
        held.networkReturns()
        await pass.value
        XCTAssertEqual(photo.status, .sent)
    }
}
