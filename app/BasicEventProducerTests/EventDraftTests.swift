import SwiftUI
import XCTest
@testable import BasicEventProducer

/// The fields of the edit sheet while the event under it changes.
@MainActor
final class EventDraftTests: XCTestCase {
    private let taken = Date(timeIntervalSince1970: 1_782_000_000.123_456)   // 00:00:00 UTC
    /// Twenty minutes earlier, with other seconds.
    private let moved = Date(timeIntervalSince1970: 1_781_998_812.5)
    private let teaHouse = EventChanges.Place.at(latitude: 35.003921348, longitude: 135.778442190)
    private let river = EventChanges.Place.at(latitude: 35.011636, longitude: 135.768029)
    private let anyTime = Date.distantPast...Date.distantFuture

    private func note(_ text: String = "Lunch") -> Event {
        let note = Event(type: .note, createdAt: taken, text: text)
        note.applyPlace(teaHouse)
        return note
    }

    /// The event as an answer of the server, or a refused edit, leaves it.
    private func change(_ event: Event, text: String? = nil, createdAt: Date? = nil, place: EventChanges.Place? = nil) {
        if let text { event.applyText(text) }
        if let createdAt { event.createdAt = createdAt }
        if let place { event.applyPlace(place) }
    }

    private func changes(_ draft: EventDraft, _ event: Event) -> EventChanges {
        draft.changes(to: event, timeRange: anyTime)
    }

    func testUntouchedFieldsTakeTheEventsNewValues() {
        let note = note()
        var draft = EventDraft(note)
        XCTAssertEqual(changes(draft, note), EventChanges())

        change(note, text: "Noodles", createdAt: moved, place: river)
        XCTAssertEqual(changes(draft, note), EventChanges(), "also before the sheet has drawn the change")
        draft.follow(.init(note))
        XCTAssertEqual(draft, EventDraft(note))
        XCTAssertEqual([draft.text, "\(draft.picked)"], ["Noodles", "\(moved)"])
        XCTAssertEqual(draft.place, river)
        XCTAssertEqual(changes(draft, note), EventChanges())

        change(note, place: .nowhere)
        draft.follow(.init(note))
        XCTAssertEqual(draft.place, .nowhere)
    }

    /// Each field is touched on its own, and the other two follow the event.
    func testATouchedFieldKeepsWhatTheOwnerEntered() {
        let edits: [(name: String, touch: (inout EventDraft) -> Void, changes: EventChanges)] = [
            ("text", { $0.text = "Lunch at noon" }, EventChanges(text: "Lunch at noon")),
            // The picker gives a minute, and the event keeps its seconds: 12.5 after the answer.
            ("time", { $0.picked = Date(timeIntervalSince1970: 1_781_996_400) },
             EventChanges(createdAt: Date(timeIntervalSince1970: 1_781_996_412.5))),
            ("place", { $0.place = .at(latitude: 35.0394, longitude: 135.7292) },
             EventChanges(place: .at(latitude: 35.0394, longitude: 135.7292))),
            ("removed place", { $0.place = .nowhere }, EventChanges(place: .nowhere)),
            ("cleared text", { $0.text = "" }, EventChanges(text: "")),
        ]
        for edit in edits {
            let note = note()
            var draft = EventDraft(note)
            edit.touch(&draft)
            let touched = draft
            change(note, text: "Noodles", createdAt: moved, place: river)
            XCTAssertEqual(changes(draft, note), edit.changes, "\(edit.name), before the sheet has drawn the change")

            draft.follow(.init(note))
            XCTAssertEqual(changes(draft, note), edit.changes, edit.name)
            XCTAssertEqual(draft.text, touched.text == "Lunch" ? "Noodles" : touched.text, edit.name)
            XCTAssertEqual(draft.picked, touched.picked == taken ? moved : touched.picked, edit.name)
            XCTAssertEqual(draft.place, touched.place == teaHouse ? river : touched.place, edit.name)
        }
    }

    func testWhatTheOwnerEnteredCanTurnOutToBeTheEventsValue() {
        let note = note()
        var draft = EventDraft(note)
        (draft.text, draft.picked, draft.place) = ("Noodles", moved - 12.5, river)
        change(note, text: "Noodles", createdAt: moved, place: river)
        draft.follow(.init(note))
        XCTAssertEqual(changes(draft, note), EventChanges())
    }

    /// The sheet shows what the event becomes, so the old value typed back in
    /// is a change once the event has another one.
    func testTheOldValueCanBeEnteredAgain() {
        let note = note()
        var draft = EventDraft(note)
        change(note, text: "Noodles")
        draft.follow(.init(note))
        draft.text = "Lunch"
        XCTAssertEqual(changes(draft, note), EventChanges(text: "Lunch"))
    }

    /// Text from the website can have white space around it.
    func testWhiteSpaceAroundTheTextIsNoChange() {
        let note = note(" Noodles\n")
        var draft = EventDraft(note)
        XCTAssertEqual(changes(draft, note), EventChanges())
        draft.text = "Noodles"
        XCTAssertEqual(changes(draft, note), EventChanges())
        draft.text = " Soba "
        XCTAssertEqual(changes(draft, note), EventChanges(text: "Soba"))
    }

    func testAnUntouchedTimeOutsideTheRangeStays() {
        let note = note()
        var draft = EventDraft(note)
        change(note, createdAt: moved)
        draft.follow(.init(note))
        draft.text = "Noodles"
        XCTAssertEqual(draft.changes(to: note, timeRange: taken...taken + 60), EventChanges(text: "Noodles"))
    }
}

/// The edit sheet on screen, while the event under it changes.
@MainActor
final class EditSheetScreenTests: XCTestCase {
    private var host: ScreenHost!
    private let moved = Date(timeIntervalSince1970: 1_781_998_812.5)

    private var store: EventStore { host.fixture.store }

    override func setUp() async throws { host = try ScreenHost() }

    override func tearDown() async throws { host.close() }

    private func edits() -> [Event] { host.fixture.allEvents.filter { $0.type == .eventEdit } }

    /// Before the first keystroke the sheet shows what the event became, and
    /// Save has nothing to send.
    func testAnUntouchedSheetShowsTheEventsNewValues() async throws {
        let note = host.fixture.attempted(.note, text: "Lunch")
        try await host.show(EditEventSheet(event: note))
        await host.settle(10) { host.enteredText == "Lunch" }

        note.applyText("Noodles")
        note.createdAt = moved
        note.applyPlace(.at(latitude: 35.011636, longitude: 135.768029))
        await host.settle(10) { host.enteredText == "Noodles" && host.pickedTime == moved }

        XCTAssertEqual(host.enteredText, "Noodles")
        XCTAssertEqual(host.pickedTime, moved)
        let showsPlace = await host.says("35.0116 north, 135.7680 east")
        XCTAssertTrue(showsPlace)
        XCTAssertEqual(host.isBarButtonEnabled("Save"), false)
    }

    func testATouchedTextStaysAndIsAllThatIsSent() async throws {
        let note = host.fixture.attempted(.note, text: "Lunch")
        try await host.show(EditEventSheet(event: note))
        try await host.type(" by the river")

        note.applyText("Noodles")
        note.createdAt = moved
        note.applyPlace(.nowhere)
        await host.settle(10) { host.pickedTime == moved }
        XCTAssertEqual(host.pickedTime, moved)
        XCTAssertEqual(host.enteredText, "Lunch by the river")

        try await host.pressBarButton("Save")
        await host.settle(10) { !edits().isEmpty }
        let edit = try XCTUnwrap(edits().first)
        XCTAssertEqual(edits().count, 1)
        XCTAssertEqual(EventChanges(edit: edit), EventChanges(text: "Lunch by the river"))
        XCTAssertEqual(note.createdAt, moved)
    }
}
