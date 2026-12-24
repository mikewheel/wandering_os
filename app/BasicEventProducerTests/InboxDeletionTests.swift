import SwiftData
import SwiftUI
import XCTest
@testable import BasicEventProducer

/// A reply leaves the Inbox once the app knows that the server has deleted its
/// trip or its question.
@MainActor
final class InboxDeletionTests: XCTestCase {
    private var fixture: StoreFixture!
    private var producer: EventProducer!
    private var inbox: InboxService!
    private let file = FileManager.default.temporaryDirectory
        .appendingPathComponent("inbox-\(UUID().uuidString).json")
    private var clock = Date(timeIntervalSince1970: 1_000_000)
    /// The server's answer to each request. Nil is no answer.
    private var status: Int? = 202
    /// Runs between a request and its answer.
    private var beforeAnswer: () -> Void = {}
    /// Says what became of a trip on the website.
    private let server = FakeTripServer()

    private var store: EventStore { fixture.store }
    private var trips: TripManager { fixture.trips }

    override func setUp() async throws {
        fixture = try StoreFixture()
        fixture.settings.produceURLString = "https://example.test/v1/produce"
        start()
    }

    override func tearDown() async throws { try? FileManager.default.removeItem(at: file) }

    // MARK: Helpers

    private func start() {
        producer = EventProducer(settings: fixture.settings, store: store,
                                 network: { NetworkStatus(isOnline: true, isExpensive: false) },
                                 transport: { [unowned self] _, _, _ in try answer() },
                                 now: { [unowned self] in clock })
        inbox = InboxService(settings: fixture.settings, trips: trips, store: store, producer: producer,
                             defaults: fixture.defaults, file: file)
    }

    private func tripState() -> TripStateService {
        TripStateService(trips: trips, store: store, client: server, tracking: NoTracking(), producer: producer,
                         defaults: fixture.defaults)
    }

    /// Shows a tab of the app.
    private func show(_ tab: some View, in host: ScreenHost, asking service: TripStateService) async throws {
        try await host.show(tab.environment(inbox).environment(store).environment(producer).environment(trips)
            .environment(service).modelContainer(store.context.container))
    }

    /// Ends the running app and starts it again on the same phone.
    private func relaunch() {
        fixture = StoreFixture(relaunching: fixture)
        start()
    }

    private func answer() throws -> (Data, URLResponse) {
        beforeAnswer()
        guard let status else { throw URLError(.timedOut) }
        return (Data("{}".utf8), HTTPURLResponse.stub(status))
    }

    private func resend() async {
        clock += RetryPolicy.maxDelay
        await producer.resendDue()
    }

    /// A question that the server has, in the trip under way.
    private func ask(_ text: String) -> Event { fixture.attempted(.note, text: "@bot \(text)?") }

    /// The bot's answer, as `GET /v1/consume` hands it out.
    private func reply(to question: Event) -> [String: Any] {
        ["schema": 1, "eventId": UUID().uuidString.lowercased(), "type": "bot_reply",
         "createdAt": "2026-12-23T16:00:00.000Z", "tzOffsetMin": -300,
         "tripId": question.tripId.map { $0.uuidString.lowercased() as Any } ?? NSNull(),
         "streamSessionId": NSNull(), "text": "Re: \(question.text ?? "")", "meta": ["replyTo": question.wireID]]
    }

    private func receive(_ replies: [[String: Any]]) throws {
        inbox.ingest(try JSONSerialization.data(withJSONObject: ["items": replies, "nextCursor": NSNull()]))
    }

    private var texts: [String?] { inbox.items.map(\.text) }

    /// What `inbox.json` holds.
    private func storedTexts() throws -> [String?] {
        try JSONDecoder().decode([InboxItem].self, from: Data(contentsOf: file)).map(\.text)
    }

    // MARK: The trip is deleted

    func testRepliesLeaveOnceTheServerAcceptsTheirTripsDeletion() async throws {
        let kyoto = trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let first = ask("Kyoto")
        trips.startTrip(named: "Osaka", publishWhileLive: true)
        let second = ask("Osaka")
        trips.endTrip()
        let third = ask("No trip")
        try receive([first, second, third].map(reply))
        let all = ["Re: @bot Kyoto?", "Re: @bot Osaka?", "Re: @bot No trip?"]
        XCTAssertEqual(texts, all)

        status = 503
        await producer.deleteTrip(kyoto.id)?.value
        XCTAssertEqual(texts, all, "the deletion waits")
        status = nil
        await resend()
        XCTAssertEqual(texts, all, "the deletion waits")

        status = 202
        await resend()
        XCTAssertEqual(texts, Array(all.dropFirst()))
        XCTAssertEqual(try storedTexts(), Array(all.dropFirst()))
    }

    /// A reply that arrives and a relaunch look at the deletions again.
    func testRepliesStayWhileTheirTripsDeletionWaitsAndAfterARefusal() async throws {
        let kyoto = trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let questions = [ask("First"), ask("Second")]
        trips.endTrip()
        try receive([reply(to: questions[0])])
        status = 503
        await producer.deleteTrip(kyoto.id)?.value

        try receive([reply(to: questions[1])])
        let all = ["Re: @bot First?", "Re: @bot Second?"]
        XCTAssertEqual(texts, all, "a reply that arrives while the deletion waits")
        relaunch()
        XCTAssertTrue(trips.isDeleted(kyoto.id))
        XCTAssertEqual(texts, all, "a launch while the deletion waits")

        status = 400
        await resend()
        XCTAssertFalse(trips.isDeleted(kyoto.id))
        XCTAssertEqual(texts, all, "the server refused the deletion")
    }

    func testRepliesLeaveWhenTheirTripWasDeletedElsewhere() async throws {
        let kyoto = trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let question = ask("Kyoto")
        trips.endTrip()
        try receive([question, ask("No trip")].map(reply))
        server.answers[kyoto.id] = .success(.deleted)

        await tripState().checkPastTrips([kyoto.id], for: .inbox)

        XCTAssertEqual(texts, ["Re: @bot No trip?"])
        XCTAssertEqual(try storedTexts(), ["Re: @bot No trip?"])
        XCTAssertTrue(question.isStored, "the trip's events stay on the phone")
    }

    /// After "Clear sent", and on a phone that was set up anew, no event names
    /// the trip, so the Outbox does not ask about it.
    func testTheInboxAsksAboutTheTripsOfItsReplies() async throws {
        let kyoto = trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let question = ask("Kyoto")
        trips.endTrip()
        var unknown = reply(to: ask("Another phone's trip"))
        let osaka = UUID()
        unknown["tripId"] = osaka.uuidString.lowercased()
        try receive([question, ask("No trip")].map(reply))
        store.delete(question)
        server.answers = [kyoto.id: .success(.deleted), osaka: .success(.deleted)]
        let host = try ScreenHost()
        defer { host.close() }

        try await show(InboxView(), in: host, asking: tripState())
        await host.settle(10) { texts.count == 1 }
        XCTAssertEqual(server.asked, [kyoto.id])
        XCTAssertEqual(texts, ["Re: @bot No trip?"])

        // While the Inbox is open.
        try receive([unknown])
        await host.settle(10) { texts.count == 1 }
        XCTAssertEqual(server.asked, [kyoto.id, osaka])
        XCTAssertEqual(texts, ["Re: @bot No trip?"])
        XCTAssertEqual(try storedTexts(), ["Re: @bot No trip?"])
    }

    /// The Inbox's question can meet an error, or come before the deletion.
    /// The Outbox asks for itself when it opens after that.
    func testTheOutboxAsksAboutATripThatTheInboxHasAskedAbout() async throws {
        let kyoto = trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let osaka = trips.startTrip(named: "Osaka", publishWhileLive: true)
        trips.endTrip()
        try receive([kyoto, osaka].map { reply(to: fixture.attempted(.note, text: "@bot \($0.name)?", in: $0)) })
        let unsent = [kyoto, osaka].map { store.create(type: .note, text: "Unsent", trip: .fixed($0.id)) }
        let service = tripState()
        let host = try ScreenHost()
        defer { host.close() }

        // An error about Kyoto, and Osaka is not deleted yet.
        server.answers = [kyoto.id: .failure(TripStateError.http(503, nil)), osaka.id: .success(.unknown)]
        try await show(InboxView(), in: host, asking: service)
        await host.settle(10) { server.asked.count == 2 }
        XCTAssertEqual(Set(server.asked), [kyoto.id, osaka.id])
        XCTAssertEqual(texts.count, 2)

        server.answers = [kyoto.id: .success(.deleted), osaka.id: .success(.deleted)]
        try await show(OutboxView(), in: host, asking: service)
        await host.settle(10) { texts.isEmpty }
        XCTAssertEqual(trips.deletedTripIDs, [kyoto.id, osaka.id])
        XCTAssertEqual(texts, [])
        await producer.flushPending()
        XCTAssertEqual(unsent.map(\.status), [.pending, .pending], "no event of a deleted trip is sent")
    }

    // MARK: The question is deleted

    func testAReplyLeavesOnceTheServerAcceptsItsQuestionsDeletion() async throws {
        let questions = [ask("Deleted"), ask("Kept"), ask("Cleared from this phone")]
        try receive(questions.map(reply))
        let all = ["Re: @bot Deleted?", "Re: @bot Kept?", "Re: @bot Cleared from this phone?"]
        store.delete(questions[2])
        store.deleteEverywhere([questions[0]])

        status = 503
        await resend()
        XCTAssertEqual(texts, all, "the deletion waits")
        status = 400
        await resend()
        XCTAssertEqual(texts, all, "the server refused the deletion")

        status = 202
        await producer.flushPending()
        XCTAssertEqual(texts, Array(all.dropFirst()))
        XCTAssertEqual(try storedTexts(), Array(all.dropFirst()))
    }

    func testADeletionDiscardedOnItsWayStillTakesTheReply() async throws {
        let question = ask("Deleted")
        try receive([reply(to: question)])
        let deletion = try XCTUnwrap(store.deleteEverywhere([question]).first)
        beforeAnswer = { [store] in store.delete(deletion) }
        await resend()
        XCTAssertFalse(deletion.isStored)
        XCTAssertEqual(texts, [])
    }

    /// The phone learns it when the question's screen opens.
    func testAReplyLeavesOnceTheAppLearnsThatTheWebsiteDeletedItsQuestion() async throws {
        let questions = [ask("Deleted"), ask("Kept")]
        let late = reply(to: questions[0])
        try receive(questions.map(reply))
        let website = FakeEventServer()
        website.answers = zip(questions, [true, false]).map { question, deleted in
            .success(.found(OwnerEvent(eventId: question.wireID, text: question.text, createdAt: question.createdAt,
                                       place: .nowhere, deleted: deleted)))
        }
        let events = EventStateService(store: store, client: website, tripState: tripState())
        for question in questions {
            let learned = await events.check(question)
            XCTAssertTrue(learned)
        }
        XCTAssertEqual(texts, ["Re: @bot Kept?"])
        XCTAssertEqual(try storedTexts(), ["Re: @bot Kept?"])
        XCTAssertTrue(questions[0].isStored, "the question stays on the phone")

        relaunch()
        try receive([late])
        XCTAssertEqual(texts, ["Re: @bot Kept?"], "a reply that was on its way")
    }

    // MARK: Replies that arrive later

    /// A reply can be on its way while the server accepts its question's deletion.
    func testALateReplyStaysOut() async throws {
        let kyoto = trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let inTrip = ask("Kyoto")
        trips.endTrip()
        let single = ask("Deleted")
        let late = [inTrip, single].map(reply)
        await producer.deleteTrip(kyoto.id)?.value
        store.deleteEverywhere([single])
        await resend()

        try receive(late)
        XCTAssertEqual(texts, [])
        relaunch()
        try receive(late + [reply(to: ask("Kept"))])
        XCTAssertEqual(texts, ["Re: @bot Kept?"])
        XCTAssertEqual(inbox.unreadCount, 1)
    }

    /// Each fix of a deleted tracking session counts as an event.
    func testTheAppRemembersTheLast500DeletedEvents() async throws {
        let questions = [ask("First"), ask("Second")]
        let late = questions.map(reply)
        let fixes = (0..<499).map { _ in
            store.insert(type: .locationStream, createdAt: Date(), text: nil, metadata: nil, trip: .fixed(nil))
        }
        for fix in fixes { fix.status = .sent }
        store.deleteEverywhere(questions + fixes)
        await resend()

        try receive(late)
        XCTAssertEqual(texts, ["Re: @bot First?"])
    }

    // MARK: Replies stored without their trip

    /// `inbox.json` as the app wrote it before replies kept their trip.
    private func storeReplies(to questions: [String]) throws {
        let items = questions.map { id in
            """
            {"createdAt":"2026-12-23T16:00:00.000Z","text":"To \(id)","meta":{"replyTo":"\(id)"},"readAt":819735744.201943,\
            "receivedAt":819735739.043191,"eventId":"\(UUID().uuidString.lowercased())","type":"bot_reply"}
            """
        }
        try Data("[\(items.joined(separator: ","))]".utf8).write(to: file)
    }

    func testAReplyStoredWithoutItsTripTakesItFromTheQuestion() async throws {
        let kyoto = trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let question = ask("Kyoto")
        trips.endTrip()
        let known = question.wireID
        let gone = UUID().uuidString.lowercased()   // a question that has left the phone
        try storeReplies(to: [known, gone])

        relaunch()
        XCTAssertEqual(texts, ["To \(known)", "To \(gone)"])
        XCTAssertEqual(inbox.items.map(\.tripId), [kyoto.id, nil])
        XCTAssertEqual(inbox.unreadCount, 0)

        // The trip is stored with the reply, so the question may leave the phone before the trip does.
        store.delete(try XCTUnwrap(store.event(withId: XCTUnwrap(UUID(uuidString: known)))))
        relaunch()
        await producer.deleteTrip(kyoto.id)?.value
        XCTAssertEqual(texts, ["To \(gone)"], "nothing on the phone names its trip")
    }

    /// The trip was deleted before the app knew the trips of its replies, or
    /// the app ended before it had removed them.
    func testRepliesAboutADeletedTripLeaveAtLaunch() throws {
        let kyoto = trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let question = ask("Kyoto")
        try storeReplies(to: [question.wireID])
        trips.markDeleted(kyoto.id)

        relaunch()
        XCTAssertEqual(texts, [])
        XCTAssertEqual(try storedTexts(), [])
    }
}

private final class NoTracking: TripTracking {
    let isStreaming = false
    let isHoldingPosition = false
    func start() {}
    func stop() -> Task<Void, Never>? { nil }
}
