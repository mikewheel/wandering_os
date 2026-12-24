import SwiftUI
import XCTest
@testable import BasicEventProducer

/// An event's screen asks the server about the event, and says what came of
/// it. The Outbox names the events that were deleted on the website.
@MainActor
final class EventStateScreenTests: XCTestCase {
    private var host: ScreenHost!

    private var fixture: StoreFixture { host.fixture }
    private let couldNotCheck = "Could not check for changes made on the website."

    override func setUp() async throws {
        host = try ScreenHost()
        fixture.settings.autoSend = false
    }

    override func tearDown() async throws { host.close() }

    // MARK: Helpers

    private func answer(_ event: Event, text: String?, deleted: Bool = false) -> Result<EventServerState, Error> {
        .success(.found(OwnerEvent(eventId: event.wireID, text: text, createdAt: event.createdAt, place: .nowhere,
                                   deleted: deleted)))
    }

    /// Opens the event's screen and gives it time to show the answer.
    private func open(_ event: Event) async throws {
        let asked = host.events.asked.count
        try await host.show(NavigationStack { EventDetailView(event: event) })
        await host.settle(10) { host.events.asked.count > asked }
        await host.settle { false }
    }

    private func labels(containing words: String) -> [String] {
        host.spoken.map(\.label).filter { $0.contains(words) }
    }

    // MARK: The event's screen

    func testTheScreenShowsWhatTheServerHas() async throws {
        let note = fixture.attempted(.note, text: "Lunch")
        host.events.answers = [answer(note, text: "Noodles by the river")]
        try await open(note)
        let isShown = await host.says("Noodles by the river")
        XCTAssertTrue(isShown)
        XCTAssertEqual(host.events.asked, [note.id])
        XCTAssertEqual(labels(containing: couldNotCheck), [])
    }

    func testTheScreenSaysWhenItCouldNotCheck() async throws {
        let note = fixture.attempted(.note, text: "Lunch")
        host.events.answers = [.failure(EventStateError.http(401))]
        try await open(note)
        let saysSo = await host.says(couldNotCheck)
        XCTAssertTrue(saysSo)

        host.events.answers = [.success(.unknown)]
        try await open(note)
        XCTAssertEqual(host.events.asked.count, 2, "each opening asks")
        XCTAssertEqual(labels(containing: couldNotCheck), [], "the server has not stored it yet")
    }

    /// The owner can have changed the event on the website after an edit that
    /// waited on the phone.
    func testTheScreenAsksAgainOnceAnEditIsAccepted() async throws {
        let note = fixture.attempted(.note, text: "Lunch")
        let edit = try XCTUnwrap(fixture.store.edit(note, text: "Noodles"))
        host.events.answers = [answer(note, text: "Soba, edited later"), answer(note, text: "Soba, edited later")]
        try await open(note)
        XCTAssertEqual(note.text, "Noodles")

        await host.producer.send(edit)
        await host.settle(10) { note.text == "Soba, edited later" }
        XCTAssertEqual(note.text, "Soba, edited later")
        XCTAssertEqual(host.events.asked, [note.id, note.id])
    }

    func testAnEventDeletedOnTheWebsiteCanOnlyBeRemoved() async throws {
        let note = fixture.attempted(.note, text: "Lunch")
        host.events.answers = [answer(note, text: nil, deleted: true)]
        try await open(note)
        let saysSo = await host.says("This event was deleted on the website")
        XCTAssertTrue(saysSo)
        XCTAssertEqual(host.spoken.filter { $0.label == "Edit note" }.map(\.isEnabled), [false])

        try await host.press(row: IndexPath(item: 1, section: host.rowCounts.count - 1))
        let question = try await host.dialog("Delete this event?")
        XCTAssertEqual(question.message,
                       "This event was deleted on the website, so only the copy on this phone is left to remove.")
        XCTAssertEqual(question.actions.map(\.title), ["Remove from this phone", "Cancel"])
        try await host.answer("Delete this event?", with: "Remove from this phone")
        await host.settle(10) { fixture.allEvents.isEmpty }
        XCTAssertEqual(fixture.allEvents.count, 0)
        XCTAssertEqual(host.server.requests.count, 0)
    }

    // MARK: A question opened from the Inbox

    /// Its reply leaves the Inbox as the screen learns of the deletion.
    func testAQuestionOpenedFromTheInboxStaysOpenWhenItsReplyLeaves() async throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("inbox-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: file) }
        let inbox = InboxService(settings: fixture.settings, trips: fixture.trips, store: fixture.store,
                                 producer: host.producer, defaults: fixture.defaults, file: file)
        fixture.settings.consumeURLString = "https://example.test/v1/consume"
        let question = fixture.attempted(.note, text: "@bot where to eat?")
        inbox.ingest(Data("""
        {"items":[{"eventId":"\(UUID().uuidString)","type":"bot_reply","createdAt":"2026-12-23T16:00:00.000Z",\
        "text":"By the river","meta":{"replyTo":"\(question.wireID)"}}],"nextCursor":null}
        """.utf8))
        host.events.answers = [answer(question, text: nil, deleted: true)]
        try await host.show(InboxView().environment(inbox))
        let isListed = await host.says("By the river")
        XCTAssertTrue(isListed)

        try await host.follow(row: IndexPath(item: 0, section: 0))
        await host.settle(10) { inbox.items.isEmpty }
        XCTAssertEqual(inbox.items.count, 0)
        await host.settle(2) { false }
        let saysSo = await host.says("This event was deleted on the website")
        XCTAssertTrue(saysSo, "the screen closed by itself")
    }

    // MARK: The edit sheet over the event's screen

    /// Holds an answer back until it is opened.
    @MainActor
    private final class Gate {
        private var waiting: CheckedContinuation<Void, Never>?

        func wait() async { await withCheckedContinuation { waiting = $0 } }
        func open() {
            waiting?.resume()
            waiting = nil
        }
    }

    /// Opens the edit sheet of a sent note while the answer about it is on its way.
    private func openSheet(of note: Event, before answer: Result<EventServerState, Error>) async throws -> Gate {
        let gate = Gate()
        host.events.answers = [answer]
        host.events.beforeAnswer = { await gate.wait() }
        try await open(note)
        try await host.press(row: IndexPath(item: 0, section: host.rowCounts.count - 1))
        await host.settle(10) { host.enteredText == "Lunch" }
        XCTAssertEqual(host.enteredText, "Lunch")
        return gate
    }

    func testAnAnswerBeforeTheFirstKeystrokeFillsTheSheet() async throws {
        let note = fixture.attempted(.note, text: "Lunch")
        let gate = try await openSheet(of: note, before: answer(note, text: "Noodles"))
        gate.open()
        await host.settle(10) { host.enteredText == "Noodles" }
        XCTAssertEqual(host.enteredText, "Noodles")
        XCTAssertEqual(host.isBarButtonEnabled("Save"), false, "nothing to send")

        try await host.type(" by the river")
        try await host.pressBarButton("Save")
        await host.settle(10) { fixture.allEvents.count == 2 }
        let edit = try XCTUnwrap(fixture.allEvents.first { $0.type == .eventEdit })
        XCTAssertEqual(EventChanges(edit: edit), EventChanges(text: "Noodles by the river"))
        XCTAssertEqual(note.serverValues?.text.value, "Noodles", "what a refusal goes back to")
    }

    func testAnAnswerAfterAKeystrokeLeavesTheTextAlone() async throws {
        let note = fixture.attempted(.note, text: "Lunch")
        let moved = Date(timeIntervalSince1970: 1_781_998_812.5)
        let gate = try await openSheet(of: note, before: .success(.found(OwnerEvent(
            eventId: note.wireID, text: "Noodles", createdAt: moved, place: .at(latitude: 35.0116, longitude: 135.768),
            deleted: false))))
        try await host.type(" by the river")
        gate.open()
        await host.settle(10) { host.pickedTime == moved }
        XCTAssertEqual(host.pickedTime, moved)
        XCTAssertEqual(host.enteredText, "Lunch by the river")

        try await host.pressBarButton("Save")
        await host.settle(10) { fixture.allEvents.count == 2 }
        let edit = try XCTUnwrap(fixture.allEvents.first { $0.type == .eventEdit })
        XCTAssertEqual(EventChanges(edit: edit), EventChanges(text: "Lunch by the river"),
                       "the time and the place are the website's, not a change back")
        XCTAssertEqual(note.createdAt, moved)
        XCTAssertEqual(note.place, .at(latitude: 35.0116, longitude: 135.768))
    }

    func testAnEventDeletedUnderTheSheetTakesNoEdit() async throws {
        let note = fixture.attempted(.note, text: "Lunch")
        let gate = try await openSheet(of: note, before: answer(note, text: nil, deleted: true))
        try await host.type(" by the river")
        try await host.barButton("Save")
        gate.open()
        await host.settle(10) { host.isBarButtonEnabled("Save") == false }
        XCTAssertEqual(host.isBarButtonEnabled("Save"), false)
        let saysWhy = await host.says("This event was deleted on the website, so it can't be edited.")
        XCTAssertTrue(saysWhy)
    }

    // MARK: Rows

    func testTheOutboxNamesAnEventDeletedOnTheWebsite() async throws {
        _ = fixture.attempted(.note, text: "Dinner")
        fixture.attempted(.note, text: "Lunch").deletedOnWebsite = true
        try await host.show(OutboxView(openSections: ["untripped"]))
        let isListed = await host.says("Dinner")
        XCTAssertTrue(isListed)
        let named = labels(containing: "Deleted on the website")
        XCTAssertEqual(named.count, 1)
        XCTAssertEqual(named.first?.contains("Lunch"), true)
    }

    func testASessionNamesAFixDeletedOnTheWebsite() async throws {
        let fixes = (0..<3).map { _ in fixture.attempted(.locationStream) }
        fixes[1].deletedOnWebsite = true
        try await host.show(NavigationStack {
            StreamSessionDetailView(session: StreamSessionGroup(id: "session", events: fixes))
        })
        // Below the map and the session's figures.
        try await host.scroll(to: IndexPath(item: 1, section: 2))
        let saysSo = await host.says("Deleted on the website")
        XCTAssertTrue(saysSo)
        XCTAssertEqual(labels(containing: "Deleted on the website").count, 1)
    }
}
