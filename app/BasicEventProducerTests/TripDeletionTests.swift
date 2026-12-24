import SwiftData
import XCTest
@testable import BasicEventProducer

/// Deleting an ended trip from the phone: one `trip_delete` is queued, and what
/// becomes of it decides whether the trip's events leave the phone or are sent
/// after all.
@MainActor
final class TripDeletionTests: XCTestCase {
    private var fixture: StoreFixture!
    private var producer: EventProducer!
    private var clock = Date(timeIntervalSince1970: 1_000_000)
    private var network = NetworkStatus(isOnline: true, isExpensive: false)
    private let heldUploads = HeldUploads()
    /// Status returned for a request, by its envelopes. Throwing means no answer.
    private var reply: ([[String: Any]]) throws -> Int = { _ in 202 }
    private var replyBody = "{}"
    /// Runs between a request and its answer.
    private var beforeAnswer: @MainActor ([[String: Any]]) async -> Void = { _ in }
    /// JSON of each request's `event` or `events` part, in order.
    private var requests: [String] = []
    /// Files of the test's events, which live in the app's own blob folder.
    private var files: [String] = []

    private var store: EventStore { fixture.store }
    private var trips: TripManager { fixture.trips }

    override func setUp() async throws {
        fixture = try StoreFixture()
        fixture.settings.produceURLString = "https://example.test/v1/produce"
        producer = makeProducer()
    }

    override func tearDown() async throws {
        for file in files { BlobStore.shared.delete(file) }
    }

    // MARK: Helpers

    private func makeProducer() -> EventProducer {
        EventProducer(settings: fixture.settings, store: store,
                      network: { [unowned self] in network },
                      transport: { [unowned self] _, body, fileOf in
                          if let fileOf, !network.isOnline { try await heldUploads.wait(fileOf) }
                          return try await respond(to: body)
                      },
                      cancelRequest: { [unowned self] in heldUploads.cancel($0) },
                      now: { [unowned self] in clock })
    }

    /// Ends the running app and starts it again on the same phone.
    private func relaunch() {
        fixture = StoreFixture(relaunching: fixture)
        producer = makeProducer()
    }

    private func respond(to body: Data) async throws -> (Data, URLResponse) {
        let parts = String(decoding: body, as: UTF8.self).components(separatedBy: "\r\n\r\n")
        let json = try XCTUnwrap(parts.dropFirst().first?.components(separatedBy: "\r\n").first)
        requests.append(json)
        await beforeAnswer(try Self.envelopes(in: json))
        return (Data(replyBody.utf8), HTTPURLResponse.stub(try reply(Self.envelopes(in: json))))
    }

    private static func envelopes(in json: String) throws -> [[String: Any]] {
        let object = try JSONSerialization.jsonObject(with: Data(json.utf8))
        if let batch = object as? [[String: Any]] { return batch }
        return [try XCTUnwrap(object as? [String: Any])]
    }

    private var sent: [[String: Any]] { requests.flatMap { (try? Self.envelopes(in: $0)) ?? [] } }
    private var sentTypes: [String] { sent.compactMap { $0["type"] as? String } }
    private var sentTexts: [String] { sent.compactMap { $0["text"] as? String } }

    /// A trip that ended on this phone, with one sent photo and one note that was never sent.
    private func endedTrip(named name: String = "Kyoto") -> TripRecord {
        let trip = trips.startTrip(named: name, publishWhileLive: true)
        photo(text: "\(name) photo", status: .sent)
        store.create(type: .note, text: "\(name) note")
        trips.endTrip()
        return trip
    }

    /// A photo of the active trip, or of `trip`, with its file.
    @discardableResult
    private func photo(text: String, status: EventStatus, in trip: TripRecord? = nil) -> Event {
        let event = try! store.create(type: .photo, text: text, trip: trip.map { .fixed($0.id) } ?? .active,
                                      blob: (Data("jpeg".utf8), "image/jpeg", "jpg"))
        event.status = status
        if status != .pending { event.lastAttemptAt = clock }
        store.save()
        files.append(event.blobFilename!)
        return event
    }

    private func events(of trip: TripRecord) -> [Event] {
        fixture.allEvents.filter { $0.tripId == trip.id && $0.type != .tripDelete }
    }

    private func sentPhoto(of trip: TripRecord) -> Event {
        events(of: trip).first { $0.type == .photo && $0.status == .sent }!
    }

    private var deletions: [Event] { fixture.allEvents.filter { $0.type == .tripDelete } }

    private func exists(_ file: String) -> Bool { BlobStore.shared.fileSize(of: file) != nil }

    /// Queues the deletion where no request can go out.
    private func deleteOffline(_ trip: TripRecord) async throws -> Event {
        network.isOnline = false
        await producer.deleteTrip(trip.id)?.value
        network.isOnline = true
        return try XCTUnwrap(deletions.last)
    }

    // MARK: What is sent

    func testTheDeletionNamesTheTripAndCarriesNothingElse() async throws {
        fixture.settings.attachDeviceContext = true
        let trip = endedTrip()

        await producer.deleteTrip(trip.id)?.value

        let deletion = try XCTUnwrap(deletions.first)
        XCTAssertEqual(requests, ["""
        {"createdAt":"\(Formatters.iso(deletion.createdAt))","eventId":"\(deletion.wireID)","schema":1,\
        "tripId":"\(trip.id.uuidString.lowercased())","type":"trip_delete",\
        "tzOffsetMin":\(EnvelopeBuilder.tzOffsetMinutes(at: deletion.createdAt))}
        """])
        XCTAssertEqual(deletion.createdAt.timeIntervalSinceNow, 0, accuracy: 60)
        XCTAssertEqual(deletion.revisionSummary, "Kyoto", "the name the Outbox lists it by")
    }

    // MARK: Which trips

    func testOnlyAnEndedTripThatIsNotMarkedCanBeDeleted() {
        let deletedElsewhere = endedTrip(named: "Nara")
        trips.markDeleted(deletedElsewhere.id)
        let ended = endedTrip()
        let active = trips.startTrip(named: "Osaka", publishWhileLive: true)
        let named = store.create(type: .note, trip: .fixed(UUID()))

        XCTAssertEqual(trips.deletionOffer(for: ended.id), .delete(trips.trip(withId: ended.id)!))
        XCTAssertEqual(trips.deletionOffer(for: active.id), .endFirst)
        XCTAssertNil(trips.deletionOffer(for: deletedElsewhere.id))
        XCTAssertNil(trips.deletionOffer(for: named.tripId), "this phone cannot tell whether the trip has ended")
        XCTAssertNil(trips.deletionOffer(for: nil))

        for tripId in [active.id, deletedElsewhere.id, named.tripId!, UUID()] {
            XCTAssertNil(producer.deleteTrip(tripId))
        }
        XCTAssertEqual(deletions.count, 0)
        XCTAssertEqual(trips.deletedTripIDs, [deletedElsewhere.id])
        XCTAssertEqual(trips.activeTrip?.id, active.id)
    }

    func testASecondTapQueuesNothing() async throws {
        let trip = endedTrip()
        _ = try await deleteOffline(trip)

        XCTAssertNil(trips.deletionOffer(for: trip.id))
        XCTAssertNil(producer.deleteTrip(trip.id))
        XCTAssertEqual(deletions.count, 1)
    }

    // MARK: While it waits

    func testTheTripIsMarkedAtOnceAndNothingLeavesThePhone() async throws {
        let trip = endedTrip()
        let other = endedTrip(named: "Osaka")
        let active = trips.startTrip(named: "Nara", publishWhileLive: true)
        let before = events(of: trip).map(\.id)

        let deletion = try await deleteOffline(trip)

        XCTAssertEqual(trips.deletedTripIDs, [trip.id])
        XCTAssertEqual(trips.waitingDeletions, [trip.id])
        XCTAssertFalse(trips.isDeleted(other.id))
        XCTAssertEqual(trips.activeTrip?.id, active.id)
        XCTAssertEqual(deletion.tripId, trip.id)
        XCTAssertEqual(deletion.tripDeletionState, .unsent)
        XCTAssertEqual(events(of: trip).map(\.id), before)
        XCTAssertTrue(files.allSatisfy(exists))
        XCTAssertEqual(requests, [])
    }

    func testOnlyTheDeletionOfTheMarkedTripGoesOut() async throws {
        let trip = endedTrip()
        let edit = try XCTUnwrap(store.edit(sentPhoto(of: trip), text: "Kyoto edit"))
        let retried = photo(text: "Kyoto retry", status: .failed, in: trip)
        _ = endedTrip(named: "Osaka")
        store.create(type: .note, text: "Untripped")
        reply = { envelopes in
            if envelopes.first?["type"] as? String == "trip_delete" { throw URLError(.timedOut) }
            return 202
        }

        await producer.deleteTrip(trip.id)?.value
        await producer.flushPending()

        XCTAssertEqual(Set(sentTexts), ["Osaka note", "Untripped"])
        XCTAssertEqual(sentTypes.filter { $0 != "note" }, ["trip_delete", "trip_delete"])
        XCTAssertEqual([edit.status, retried.status], [.pending, .failed])
    }

    func testTheDeletionTravelsAlone() async throws {
        let trip = endedTrip()
        let elsewhere = fixture.attempted(.note, text: "Old")
        _ = try await deleteOffline(trip)
        store.edit(elsewhere, text: "New")
        store.create(type: .locationStream)

        await producer.flushPending()

        XCTAssertEqual(requests.filter { $0.contains("trip_delete") }.count, 1)
        XCTAssertTrue(requests.contains { $0.hasPrefix("{") && $0.contains("trip_delete") }, "not in an `events` batch")
    }

    func testTheDeletionGoesAheadOfWhatWasWaiting() async throws {
        let trip = endedTrip()
        store.edit(fixture.attempted(.note, text: "Old"), text: "New")
        store.create(type: .note, text: "Untripped")
        photo(text: "Untripped photo", status: .pending)
        _ = try await deleteOffline(trip)

        await producer.resendDue()

        XCTAssertEqual(sentTypes, ["trip_delete", "event_edit", "note", "photo"])
    }

    /// The deletion is the first request of a pass, so a server that keeps
    /// failing it must not keep everything else on the phone.
    func testADeletionThatKeepsFailingHoldsUpNothing() async throws {
        let trip = endedTrip()
        reply = { $0.first?["type"] as? String == "trip_delete" ? 500 : 202 }
        await producer.deleteTrip(trip.id)?.value
        let note = store.create(type: .note, text: "Untripped")
        clock += RetryPolicy.maxDelay

        await producer.resendDue()

        XCTAssertEqual(sentTypes, ["trip_delete", "trip_delete", "note"])
        XCTAssertEqual(note.status, .sent)
        XCTAssertEqual(deletions.map(\.tripDeletionState), [.unanswered])
    }

    func testWithAutoSendOffTheDeletionWaitsForSendAll() async throws {
        fixture.settings.autoSend = false
        let trip = endedTrip()

        await producer.deleteTrip(trip.id)?.value
        await producer.resendDue()
        XCTAssertEqual(requests, [])
        XCTAssertTrue(trips.isDeleted(trip.id))
        XCTAssertEqual(events(of: trip).count, 2)

        await producer.flushPending()
        XCTAssertEqual(sentTypes, ["trip_delete"])
        XCTAssertEqual(events(of: trip).count, 0)
    }

    /// A pass can be busy for minutes with the files of other trips. The send
    /// that background time covers would then end at once, with nothing sent.
    func testTheDeletionGoesOutBesideAPassThatIsRunning() async {
        store.create(type: .note, text: "Untripped")
        let trip = endedTrip()
        var answer: CheckedContinuation<Void, Never>?
        beforeAnswer = { envelopes in
            guard envelopes.first?["text"] as? String == "Untripped" else { return }
            await withCheckedContinuation { answer = $0 }
        }
        let pass = Task { await producer.resendDue() }
        await waitUntil("the pass waits for the note's answer") { answer != nil }

        await producer.deleteTrip(trip.id)?.value

        XCTAssertEqual(deletions.map(\.tripDeletionState), [.accepted])
        answer?.resume()
        await pass.value
        XCTAssertEqual(sentTypes, ["note", "trip_delete"])
    }

    /// "Send all" without a network waits at its first photo, and it made its
    /// list before the trip was deleted.
    func testADeletionConfirmedDuringAPassGoesAheadOfTheRestOfIt() async throws {
        let trip = endedTrip()
        let backlog = (1...3).map { photo(text: "Backlog \($0)", status: .failed) }
        network.isOnline = false
        reply = { [unowned self] _ in
            guard network.isOnline else { throw URLError(.notConnectedToInternet) }
            return 202
        }
        let sendAll = Task { await producer.flushPending() }
        await waitUntil("the first photo waits for the network") { heldUploads.eventIDs == [backlog[0].id] }
        await producer.deleteTrip(trip.id)?.value
        XCTAssertEqual(deletions.map(\.lastError), ["Waiting for a network connection"])
        requests = []

        network.isOnline = true
        heldUploads.networkReturns()
        await sendAll.value

        XCTAssertEqual(sentTypes, ["photo", "trip_delete", "photo", "photo"])
    }

    /// The first attempt fails beside a pass, and its delay ends before the pass does.
    func testARetriedDeletionGoesAheadOfTheRestOfARunningPass() async {
        for n in 1...3 { store.create(type: .note, text: "Untripped \(n)") }
        let trip = endedTrip()
        var answer: CheckedContinuation<Void, Never>?
        beforeAnswer = { envelopes in
            guard envelopes.first?["text"] as? String == "Untripped 1" else { return }
            await withCheckedContinuation { answer = $0 }
        }
        var failures = 1
        reply = { envelopes in
            guard envelopes.first?["type"] as? String == "trip_delete", failures > 0 else { return 202 }
            failures -= 1
            return 503
        }
        let pass = Task { await producer.resendDue() }
        await waitUntil("the pass waits for the first note's answer") { answer != nil }
        await producer.deleteTrip(trip.id)?.value
        XCTAssertEqual(deletions.map(\.tripDeletionState), [.unanswered])

        clock += RetryPolicy.maxDelay
        answer?.resume()
        await pass.value

        XCTAssertEqual(sentTypes, ["note", "trip_delete", "trip_delete", "note", "note"])
    }

    /// Every delay is over by the next request, for the deletions and for the notes.
    func testSendAllTriesEachCaptureOnceWhileDeletionsKeepFailing() async throws {
        for n in 1...3 { store.create(type: .note, text: "Untripped \(n)") }
        for trip in [endedTrip(), endedTrip(named: "Osaka")] { _ = try await deleteOffline(trip) }
        reply = { [unowned self] _ in
            clock += RetryPolicy.maxDelay
            // Ends a pass that would go on without end.
            if requests.count == 20 { fixture.settings.autoSend = false }
            return 503
        }

        await producer.flushPending()

        let bothDeletions = ["trip_delete", "trip_delete"]
        XCTAssertEqual(sentTypes, bothDeletions + ["note"] + bothDeletions + ["note"] + bothDeletions + ["note"] + bothDeletions)
        XCTAssertEqual(requests.count, 11, "Each goes out alone")
        XCTAssertEqual(sentTexts, ["Untripped 1", "Untripped 2", "Untripped 3"])
    }

    /// The list of a pass keeps the place of a deletion that is discarded meanwhile.
    func testTheDeletionBehindADiscardedOneIsTriedOnce() async throws {
        let first = try await deleteOffline(endedTrip())
        let second = try await deleteOffline(endedTrip(named: "Osaka"))
        let third = try await deleteOffline(endedTrip(named: "Nara"))
        beforeAnswer = { [unowned self] _ in
            if requests.count == 1 { store.delete([second]) }
        }
        reply = { _ in 503 }

        await producer.resendDue()

        XCTAssertEqual(sent.compactMap { $0["eventId"] as? String }, [first.wireID, third.wireID])
    }

    /// The fixes that tracking holds go out before the deletion, and a pass reaches it meanwhile.
    func testADeletionThatAPassTriedMeanwhileWaitsOutItsDelay() async {
        store.create(type: .note, text: "Untripped")
        let trip = endedTrip()
        var noteAnswer: CheckedContinuation<Void, Never>?
        var fixesAnswer: CheckedContinuation<Void, Never>?
        beforeAnswer = { envelopes in
            guard envelopes.first?["text"] as? String == "Untripped" else { return }
            await withCheckedContinuation { noteAnswer = $0 }
        }
        reply = { $0.first?["type"] as? String == "trip_delete" ? 503 : 202 }
        let pass = Task { await producer.resendDue() }
        await waitUntil("the pass waits for the note's answer") { noteAnswer != nil }
        producer.flushBufferedFixes = { await withCheckedContinuation { fixesAnswer = $0 } }
        let send = producer.deleteTrip(trip.id)
        await waitUntil("the send waits for the fixes") { fixesAnswer != nil }
        noteAnswer?.resume()
        await pass.value
        fixesAnswer?.resume()
        await send?.value

        XCTAssertEqual(sentTypes, ["note", "trip_delete"])
    }

    /// A deletion that waits for the network is due again as soon as it was held.
    func testSendAllWithoutANetworkEndsWhileADeletionWaits() async throws {
        let trip = endedTrip()
        for n in 1...2 { store.create(type: .note, text: "Untripped \(n)") }
        network.isOnline = false
        reply = { _ in throw URLError(.notConnectedToInternet) }
        await producer.deleteTrip(trip.id)?.value

        await producer.flushPending()

        XCTAssertEqual(sentTypes, ["note", "note"])
        XCTAssertEqual(deletions.map(\.tripDeletionState), [.unsent])
    }

    func testTheAppAsksForTimeToSendTheDeletion() async {
        var covered: [String] = []
        producer.keepAwake = { name, _ in covered.append(name) }
        let trip = endedTrip()
        await producer.deleteTrip(trip.id)?.value
        XCTAssertEqual(covered, ["Delete trip"])
    }

    /// The screens of the trip's events differ between the two: what is
    /// queued while the deletion waits can still be published.
    func testAWaitingDeletionIsToldFromAConfirmedOne() async throws {
        let trip = endedTrip()
        XCTAssertNil(trips.deletedMark(of: trip.id))
        XCTAssertNil(trips.deletedMark(of: nil))

        let deletion = try await deleteOffline(trip)
        XCTAssertEqual(trips.deletedMark(of: trip.id), .waiting)
        XCTAssertEqual(trips.deletedMark(for: sentPhoto(of: trip)), .waiting)
        XCTAssertNil(trips.deletedMark(for: deletion), "it goes out")

        trips.markDeleted(trip.id)
        XCTAssertEqual(trips.deletedMark(of: trip.id), .confirmed, "the server reported it deleted, so it cannot come back")
    }

    // MARK: Files on their way

    /// iOS keeps a request that carries a file until the network returns.
    func testAPhotoThatWaitsForTheNetworkIsNotSentAfterTheDeletion() async throws {
        network.isOnline = false
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let stopped = photo(text: "Kyoto photo", status: .pending)
        let osaka = trips.startTrip(named: "Osaka", publishWhileLive: true)
        let other = photo(text: "Osaka photo", status: .pending, in: osaka)
        let sends = [stopped, other].map { producer.submit($0) }
        await waitUntil("both wait for the network") { heldUploads.eventIDs == [stopped.id, other.id] }
        XCTAssertEqual(stopped.status, .sending)

        await producer.deleteTrip(trip.id)?.value

        XCTAssertEqual(heldUploads.eventIDs, [other.id])
        network.isOnline = true
        heldUploads.networkReturns()
        for send in sends { await send.value }
        XCTAssertEqual(sentTexts, ["Osaka photo"])
        XCTAssertEqual(stopped.status, .pending)
        XCTAssertNil(stopped.lastError)
        XCTAssertEqual(stopped.attemptCount, 0, "it goes out without a delay if the trip comes back")

        store.delete(deletions)
        await producer.resendDue()
        XCTAssertEqual(sentTexts, ["Osaka photo", "Kyoto photo"])
    }

    /// iOS goes on with the request after the app that made it has stopped.
    func testAPhotoFromBeforeARelaunchIsNotSentAfterTheDeletion() async throws {
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let id = photo(text: "Kyoto photo", status: .sending).id
        trips.endTrip()
        let upload = Task { try await heldUploads.wait(id) }
        await waitUntil("iOS holds the request") { heldUploads.eventIDs == [id] }

        relaunch()
        await producer.deleteTrip(trip.id)?.value

        XCTAssertEqual(heldUploads.eventIDs, [])
        heldUploads.networkReturns()
        _ = await upload.result
    }

    /// The request is written to disk first, and until then the session has
    /// nothing to cancel.
    func testAPhotoWhoseRequestIsStillBeingWrittenIsNotSentAfterTheDeletion() async throws {
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let stopped = photo(text: "Kyoto photo", status: .pending)
        trips.endTrip()
        var written: CheckedContinuation<Void, Never>?
        producer = EventProducer(settings: fixture.settings, store: store,
                                 network: { [unowned self] in network },
                                 transport: { [unowned self] _, body, fileOf in
                                     if fileOf != nil {
                                         await withCheckedContinuation { written = $0 }
                                         try Task.checkCancellation()
                                     }
                                     return try await respond(to: body)
                                 },
                                 cancelRequest: { _ in },
                                 now: { [unowned self] in clock })
        let send = producer.submit(stopped)
        await waitUntil("the request is being written") { written != nil }

        await producer.deleteTrip(trip.id)?.value

        written?.resume()
        await send.value
        XCTAssertEqual(sentTypes, ["trip_delete"])
    }

    /// The stop says nothing about the network, so the pass goes on.
    func testAPassGoesOnAfterAPhotoThatTheDeletionStopped() async throws {
        store.create(type: .note, text: "First")
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let stopped = photo(text: "Kyoto photo", status: .pending)
        trips.endTrip()
        store.create(type: .note, text: "Last")
        beforeAnswer = { [unowned self] _ in network.isOnline = false }
        let pass = Task { await producer.resendDue() }
        await waitUntil("the network went after the first note") { heldUploads.eventIDs == [stopped.id] }

        await producer.deleteTrip(trip.id)?.value

        network.isOnline = true
        heldUploads.networkReturns()
        await pass.value
        XCTAssertEqual(sentTexts, ["First", "Last"])
    }

    // MARK: Accepted

    func testTheTripsEventsAndFilesLeaveOnceTheServerHasTheDeletion() async throws {
        let trip = endedTrip()
        store.edit(sentPhoto(of: trip), text: "Edited")
        let gone = files
        let other = endedTrip(named: "Osaka")
        fixture.settings.autoSend = false
        let active = trips.startTrip(named: "Nara", publishWhileLive: true)
        let note = store.create(type: .note, text: "Nara note")
        let untripped = store.create(type: .note, trip: .fixed(nil))
        fixture.settings.autoSend = true
        var heldDuringTheRequest = 0
        reply = { [unowned self] envelopes in
            guard envelopes.first?["type"] as? String == "trip_delete" else { throw URLError(.timedOut) }
            heldDuringTheRequest = events(of: trip).count
            XCTAssertTrue(gone.allSatisfy(exists))
            return 202
        }

        let deletion = try await deleteOffline(trip)
        await producer.send(deletion)

        XCTAssertEqual(heldDuringTheRequest, 3, "all of them, until the answer is in")
        XCTAssertEqual(events(of: trip).count, 0, "its queued edit included")
        XCTAssertEqual(gone.filter(exists), [])
        XCTAssertEqual(deletion.tripDeletionState, .accepted)
        XCTAssertTrue(trips.isDeleted(trip.id))
        XCTAssertEqual(trips.waitingDeletions, [])
        XCTAssertEqual(trips.name(for: trip.id), "Kyoto")
        XCTAssertEqual(events(of: other).count, 2)
        XCTAssertTrue(files.filter { !gone.contains($0) }.allSatisfy(exists))
        XCTAssertEqual(trips.activeTrip?.id, active.id)
        XCTAssertNotNil(store.event(withId: note.id))
        XCTAssertNotNil(store.event(withId: untripped.id))
    }

    /// A workout route read later stays off the phone's track and out of the
    /// trips' pauses, also where the events that hold them have left.
    func testTheTripsTrackAndPausesAreKeptWhenItsEventsLeave() async throws {
        let start = Date(timeIntervalSinceNow: -7_200)
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: true, at: start)
        for offset in [60.0, 120] { store.create(type: .locationStream, createdAt: start + offset) }
        // As a build without the workout import left them: the trip's record lacks this pause.
        store.create(type: .tripPause, createdAt: start + 600)
        store.create(type: .tripResume, createdAt: start + 900)
        trips.endTrip()

        await producer.deleteTrip(trip.id)?.value

        XCTAssertTrue(events(of: trip).isEmpty)
        XCTAssertEqual(store.removedPhoneTrack(from: start, to: start + 3_600),
                       [DateInterval(start: start + 60, end: start + 120)])
        XCTAssertEqual(trips.trip(withId: trip.id)?.endedPauses, [DateInterval(start: start + 600, end: start + 900)])
    }

    func testADuplicateAnswerCountsAsAccepted() async throws {
        let trip = endedTrip()
        replyBody = #"{"eventId":"x","duplicate":true,"seq":"01"}"#
        await producer.deleteTrip(trip.id)?.value
        XCTAssertEqual(events(of: trip).count, 0)
        XCTAssertEqual(deletions.first?.status, .sent)
    }

    func testAnAcceptedDeletionIsForgottenAtTheNextLaunchAndTheMarkStays() async {
        let trip = endedTrip()
        await producer.deleteTrip(trip.id)?.value

        relaunch()

        XCTAssertEqual(deletions.count, 0)
        XCTAssertEqual(events(of: trip).count, 0)
        XCTAssertTrue(trips.isDeleted(trip.id))
        XCTAssertNil(trips.deletionOffer(for: trip.id))
        XCTAssertEqual(trips.trip(on: trip.startedAt)?.id, trip.id, "a library item from its dates still joins it")
    }

    /// The app can be stopped after any save, and starts from what it saved.
    func testTheAnswerAndTheRemovalAreSavedTogether() async {
        let trip = endedTrip()
        let container = store.context.container
        var saves: [(isAccepted: Bool, eventsLeft: Int)] = []
        let observer = NotificationCenter.default.addObserver(forName: ModelContext.didSave, object: store.context,
                                                              queue: nil) { _ in
            MainActor.assumeIsolated {
                let saved = (try? ModelContext(container).fetch(FetchDescriptor<Event>())) ?? []
                saves.append((isAccepted: saved.contains { $0.type == .tripDelete && $0.status == .sent },
                              eventsLeft: saved.filter { $0.type != .tripDelete }.count))
            }
        }
        defer { NotificationCenter.default.removeObserver(observer) }

        await producer.deleteTrip(trip.id)?.value

        XCTAssertEqual(saves.filter(\.isAccepted).map(\.eventsLeft).max(), 0)
        XCTAssertEqual(saves.filter { !$0.isAccepted }.map(\.eventsLeft).min(), 2)
    }

    // MARK: Refused

    func testARefusalBringsTheTripBackAsItWas() async throws {
        let trip = endedTrip()
        let note = try XCTUnwrap(events(of: trip).first { $0.type == .note })
        let deletion = try await deleteOffline(trip)
        reply = { $0.first?["type"] as? String == "trip_delete" ? 400 : 202 }
        replyBody = #"{"error":"trip_delete is not a known type"}"#

        await producer.send(deletion)

        XCTAssertEqual(deletion.tripDeletionState, .refused)
        XCTAssertEqual(deletion.lastError, "trip_delete is not a known type")
        XCTAssertFalse(trips.isDeleted(trip.id))
        XCTAssertEqual(events(of: trip).count, 2)
        XCTAssertTrue(files.allSatisfy(exists))
        XCTAssertEqual(trips.trip(withId: trip.id)?.endedAt != nil, true)

        await producer.resendDue()
        XCTAssertEqual(note.status, .sent, "its unsent events go out again")
        relaunch()
        XCTAssertFalse(trips.isDeleted(trip.id))
        XCTAssertEqual(deletions.map(\.tripDeletionState), [.refused], "kept with its reason")
    }

    /// The trip is back, so sending the refused deletion again would delete it
    /// without a new question.
    func testARefusedDeletionIsNotSentAgain() async throws {
        let trip = endedTrip()
        let refused = try await deleteOffline(trip)
        reply = { $0.first?["type"] as? String == "trip_delete" ? 422 : 202 }
        await producer.send(refused)
        reply = { _ in 202 }

        clock += RetryPolicy.maxDelay
        await producer.resendDue()
        await producer.flushPending()
        await producer.send(refused)
        XCTAssertEqual(sentTypes.filter { $0 == "trip_delete" }.count, 1)

        XCTAssertNotNil(trips.deletionOffer(for: trip.id))
        await producer.deleteTrip(trip.id)?.value
        XCTAssertEqual(deletions.map(\.status), [.sent], "the new deletion replaces the refused one")
        XCTAssertEqual(events(of: trip).count, 0)
    }

    // MARK: No answer, or one that settles nothing

    func testAServerErrorKeepsEverythingAndRetriesWithTheSameID() async throws {
        let trip = endedTrip()
        reply = { _ in 500 }
        await producer.deleteTrip(trip.id)?.value

        let deletion = try XCTUnwrap(deletions.first)
        XCTAssertEqual(deletion.tripDeletionState, .unanswered)
        XCTAssertTrue(trips.isDeleted(trip.id))
        XCTAssertEqual(events(of: trip).count, 2)

        reply = { _ in 202 }
        clock += RetryPolicy.maxDelay
        await producer.resendDue()
        XCTAssertEqual(sent.map { $0["eventId"] as? String }, [deletion.wireID, deletion.wireID])
        XCTAssertEqual(events(of: trip).count, 0)
    }

    /// The server may have the deletion, and a trip it deleted cannot come back.
    func testADeletionTheServerMayHaveCannotBeDiscarded() async throws {
        let trip = endedTrip()
        reply = { _ in throw URLError(.timedOut) }
        await producer.deleteTrip(trip.id)?.value
        let deletion = try XCTUnwrap(deletions.first)

        store.delete(deletion)

        XCTAssertEqual(deletions.map(\.id), [deletion.id])
        XCTAssertTrue(trips.isDeleted(trip.id))

        relaunch()
        store.delete(try XCTUnwrap(deletions.first))
        XCTAssertEqual(deletions.count, 1, "nor after a relaunch")
    }

    func testAnAttemptThatCannotHaveArrivedLeavesTheDeletionDiscardable() async throws {
        let failures: [() throws -> Int] = [
            { throw URLError(.cannotFindHost) },
            { throw URLError(.cannotConnectToHost) },
            { 401 },
            { 429 },
        ]
        for (index, failure) in failures.enumerated() {
            let trip = endedTrip(named: "Trip \(index)")
            reply = { _ in try failure() }
            clock += RetryPolicy.maxDelay
            await producer.deleteTrip(trip.id)?.value
            let deletion = try XCTUnwrap(deletions.first)
            XCTAssertNotNil(deletion.lastError)
            XCTAssertEqual(deletion.tripDeletionState, .unsent, "failure \(index)")

            store.delete(deletion)
            XCTAssertFalse(trips.isDeleted(trip.id), "failure \(index)")
            store.delete(events(of: trip))
        }
    }

    /// An error does not always tell whether the request left the phone, so
    /// without a network there is no attempt, whatever the owner taps.
    func testWithoutANetworkTheDeletionIsNotAttempted() async throws {
        let trip = endedTrip()
        let deletion = try await deleteOffline(trip)
        network.isOnline = false

        await producer.flushPending()
        await producer.send(deletion)

        XCTAssertEqual(requests, [])
        XCTAssertEqual(deletion.lastError, "Waiting for a network connection")
        XCTAssertEqual(deletion.tripDeletionState, .unsent)

        network.isOnline = true
        await producer.resendDue()
        XCTAssertEqual(sentTypes, ["trip_delete"])
        XCTAssertNil(deletion.lastError)
    }

    func testARefusedTokenAfterALostAnswerLeavesTheDeletionInDoubt() async throws {
        let trip = endedTrip()
        reply = { _ in throw URLError(.networkConnectionLost) }
        await producer.deleteTrip(trip.id)?.value
        reply = { _ in 401 }
        await producer.flushPending()
        XCTAssertEqual(deletions.map(\.tripDeletionState), [.unanswered])
    }

    func testADeletionOnItsWayCannotBeDiscarded() async throws {
        let trip = endedTrip()
        reply = { [unowned self] _ in
            XCTAssertEqual(deletions.map(\.tripDeletionState), [.unanswered])
            store.delete(deletions)
            return 202
        }
        await producer.deleteTrip(trip.id)?.value
        XCTAssertEqual(deletions.map(\.tripDeletionState), [.accepted])
        XCTAssertEqual(events(of: trip).count, 0)
    }

    // MARK: Discarded

    func testDiscardingAnUnsentDeletionBringsTheTripBack() async throws {
        let trip = endedTrip()
        let note = try XCTUnwrap(events(of: trip).first { $0.type == .note })
        let deletion = try await deleteOffline(trip)

        store.delete(deletion)
        await producer.resendDue()

        XCTAssertFalse(trips.isDeleted(trip.id))
        XCTAssertEqual(trips.deletionOffer(for: trip.id), .delete(trips.trip(withId: trip.id)!))
        XCTAssertEqual(events(of: trip).count, 2)
        XCTAssertEqual(note.status, .sent)
        XCTAssertEqual(sentTypes, ["note"], "no trip_delete")
    }

    func testDiscardingLeavesATripTheServerReportedDeletedMarked() async throws {
        let trip = endedTrip()
        let deletion = try await deleteOffline(trip)
        trips.markDeleted(trip.id)   // the answer to a check made before
        store.delete(deletion)
        await producer.flushPending()
        XCTAssertTrue(trips.isDeleted(trip.id))
        XCTAssertEqual(requests, [])
    }

    // MARK: Relaunches

    func testARelaunchBeforeSendingKeepsTheMarkAndSendsTheSameDeletion() async throws {
        let trip = endedTrip()
        let id = try await deleteOffline(trip).wireID

        relaunch()
        XCTAssertTrue(trips.isDeleted(trip.id))
        XCTAssertEqual(events(of: trip).count, 2)

        await producer.resendDue()
        XCTAssertEqual(sentTypes, ["trip_delete"])
        XCTAssertEqual(sent.first?["eventId"] as? String, id)
        XCTAssertEqual(events(of: trip).count, 0)
    }

    /// The app ended after the server took the deletion and before the phone
    /// recorded the answer.
    func testARelaunchBetweenAcceptanceAndRemovalAsksAgainAndThenRemoves() async throws {
        let trip = endedTrip()
        let deletion = try await deleteOffline(trip)
        let id = deletion.wireID
        deletion.status = .sending
        deletion.lastAttemptAt = clock
        store.save()

        relaunch()
        XCTAssertEqual(deletions.map(\.tripDeletionState), [.unanswered])
        XCTAssertTrue(trips.isDeleted(trip.id))
        XCTAssertEqual(events(of: trip).count, 2)

        replyBody = #"{"duplicate":true}"#
        await producer.resendDue()
        XCTAssertEqual(sent.map { $0["eventId"] as? String }, [id])
        XCTAssertEqual(events(of: trip).count, 0)
        XCTAssertEqual(files.filter(exists), [])
    }

    // MARK: Events saved after the owner confirmed

    /// The question counted the events the phone held then, so a library item
    /// saved into the trip while the deletion waits stays, as one saved after
    /// the answer does.
    func testAnEventSavedWhileTheDeletionWaitsStaysOnThePhone() async throws {
        let trip = endedTrip()
        let deletion = try await deleteOffline(trip)
        let late = store.create(type: .photo, text: "Library", trip: .fixed(trip.id))

        await producer.send(deletion)
        await producer.flushPending()

        XCTAssertEqual(events(of: trip).map(\.id), [late.id])
        XCTAssertEqual(sentTypes, ["trip_delete"])
        XCTAssertEqual(late.status, .pending)
    }

    func testALaterDeletionCountsAndRemovesIt() async throws {
        let trip = endedTrip()
        let first = try await deleteOffline(trip)
        store.create(type: .photo, text: "Library", trip: .fixed(trip.id))
        store.delete(first)

        await producer.deleteTrip(trip.id)?.value

        XCTAssertEqual(events(of: trip).count, 0)
    }

    /// The trip can still come back, and its page would then lack the edit.
    func testAnEditMadeWhileTheDeletionWaitsGoesOutIfTheTripComesBack() async throws {
        let trip = endedTrip()
        let deletion = try await deleteOffline(trip)
        let edit = try XCTUnwrap(store.edit(sentPhoto(of: trip), text: "Edited"))
        fixture.settings.autoSend = false
        await producer.send(edit)
        XCTAssertEqual(edit.status, .pending, "it stays here with the trip")

        store.delete(deletion)
        await producer.send(edit)
        XCTAssertEqual(sentTypes, ["event_edit"])
    }

    /// The same for an event taken off this phone meanwhile, which could not
    /// be deleted from here once the trip is back.
    func testAnEventDeletedEverywhereWhileTheDeletionWaitsLeavesThePageIfTheTripComesBack() async throws {
        let trip = endedTrip()
        let deletion = try await deleteOffline(trip)
        let photo = sentPhoto(of: trip)
        let target = photo.wireID
        let queued = try XCTUnwrap(store.deleteEverywhere([photo]).first)
        fixture.settings.autoSend = false
        await producer.send(queued)
        XCTAssertEqual(requests, [], "it stays here with the trip")

        store.delete(deletion)
        await producer.send(queued)
        XCTAssertEqual(sentTypes, ["event_delete"])
        XCTAssertEqual((sent.first?["meta"] as? [String: Any])?["targetEventId"] as? String, target)
    }

    func testAnEditMadeWhileTheDeletionWaitsLeavesWithTheTrip() async throws {
        let trip = endedTrip()
        let deletion = try await deleteOffline(trip)
        store.edit(sentPhoto(of: trip), text: "Edited")
        await producer.send(deletion)
        XCTAssertEqual(events(of: trip).count, 0)
        XCTAssertNil(store.edit(fixture.attempted(.note, text: "Old", in: trip), text: "New"),
                     "the server has the deletion, so a later edit has nowhere to go")
    }
}
