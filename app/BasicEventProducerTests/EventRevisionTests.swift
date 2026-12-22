import XCTest
@testable import BasicEventProducer

/// Editing and deleting events: what changes on the phone, and what is queued
/// for the server.
@MainActor
final class EventRevisionTests: XCTestCase {
    private var fixture: StoreFixture!
    private var store: EventStore { fixture.store }

    override func setUp() async throws {
        fixture = try StoreFixture()
    }

    override func tearDown() async throws {
        fixture = nil
    }

    private func envelope(_ event: Event?) throws -> EnvelopeV1 {
        EnvelopeBuilder.envelope(for: try XCTUnwrap(event))
    }

    // MARK: Types (mirrors canEditText and canDelete in services/shared/src/revisions.ts)

    func testEditableTypes() {
        let editable: Set<EventType> = [.note, .location, .photo, .video, .audio, .tripStart, .tripSummary]
        XCTAssertEqual(Set(EventType.allCases.filter(\.canEditText)), editable)
    }

    func testDeletableTypes() {
        let fixed: Set<EventType> = [.tripStart, .tripEnd, .eventEdit, .eventDelete]
        XCTAssertEqual(Set(EventType.allCases.filter { !$0.canDelete }), fixed)
    }

    // MARK: Editing

    func testEditingAnEventNeverAttemptedStaysLocal() {
        let note = store.create(type: .note, text: "Frist",
                                metadata: NoteMetrics.metadata(for: "Frist"))
        XCTAssertNil(store.edit(note, text: "First draft"))
        XCTAssertEqual(note.text, "First draft")
        XCTAssertEqual(note.metadata["characterCount"], .int(11))
        XCTAssertEqual(fixture.allEvents.map(\.id), [note.id])
    }

    func testEditingASentEventChangesTheCopyAndQueuesAnEdit() throws {
        let trip = fixture.trips.startTrip(named: "Kyoto")
        let note = fixture.attempted(.note, text: "Old")
        fixture.trips.endTrip()
        fixture.trips.startTrip(named: "Osaka")

        let edit = try envelope(store.edit(note, text: " New "))

        XCTAssertEqual(note.text, "New")
        XCTAssertEqual(note.status, .sent)
        XCTAssertEqual(edit.type, "event_edit")
        XCTAssertEqual(edit.text, "New")
        XCTAssertEqual(edit.tripId, trip.id.uuidString.lowercased(), "the target's trip, not the active one")
        XCTAssertEqual(edit.meta, ["targetEventId": .string(note.id.uuidString.lowercased())])
    }

    func testEditingAnUntrippedEventDuringATripStaysUntripped() throws {
        let note = fixture.attempted(.note, text: "Old")
        fixture.trips.startTrip(named: "Kyoto")
        XCTAssertNil(try envelope(store.edit(note, text: "New")).tripId)
    }

    func testClearingACaptionSendsEmptyText() throws {
        let photo = fixture.attempted(.photo, text: "Caption")
        let edit = try envelope(store.edit(photo, text: ""))
        XCTAssertEqual(edit.text, "")
        XCTAssertNil(photo.text)
    }

    func testFailedAndInFlightEventsMayHaveArrivedSoTheyQueueAnEdit() {
        for status in [EventStatus.failed, .sending, .pending] {
            let note = fixture.attempted(.note, text: "Old", status: status)
            XCTAssertNotNil(store.edit(note, text: "New"), "\(status)")
        }
    }

    func testUnchangedTextAndFixedTypesQueueNothing() {
        let note = fixture.attempted(.note, text: "Same")
        XCTAssertNil(store.edit(note, text: "Same "))
        let fix = fixture.attempted(.locationStream)
        XCTAssertNil(store.edit(fix, text: "Text"))
        XCTAssertNil(fix.text)
    }

    func testEditingATripStartRenamesTheTrip() throws {
        let trip = fixture.trips.startTrip(named: "Kyto")
        let start = fixture.attempted(.tripStart, text: "Kyto")

        XCTAssertNil(store.edit(start, text: "  "), "a trip keeps a name")
        XCTAssertEqual(fixture.trips.name(for: trip.id), "Kyto")

        let edit = try envelope(store.edit(start, text: "Kyoto"))
        XCTAssertEqual(edit.text, "Kyoto")
        XCTAssertEqual(fixture.trips.name(for: trip.id), "Kyoto")
        XCTAssertEqual(start.metadata["name"], .string("Kyoto"))
    }

    // MARK: Deleting

    func testDeletingAnEventNeverAttemptedSendsNothing() {
        let note = store.create(type: .note, text: "Draft")
        XCTAssertEqual(store.deleteEverywhere([note]).count, 0)
        XCTAssertEqual(fixture.allEvents.count, 0)
    }

    func testAQueuedDeleteOutlivesItsTarget() throws {
        let trip = fixture.trips.startTrip(named: "Kyoto")
        let photo = fixture.attempted(.photo, text: "Caption", status: .failed)
        let photoId = photo.id

        let queued = store.deleteEverywhere([photo])

        XCTAssertEqual(fixture.allEvents.map(\.id), queued.map(\.id), "only the deletion is left")
        XCTAssertNil(store.event(withId: photoId))
        let delete = try envelope(fixture.allEvents.first)
        XCTAssertEqual(delete.type, "event_delete")
        XCTAssertNil(delete.text)
        XCTAssertEqual(delete.tripId, trip.id.uuidString.lowercased())
        XCTAssertEqual(delete.meta, ["targetEventId": .string(photoId.uuidString.lowercased())])
        XCTAssertEqual(fixture.allEvents.first?.status, .pending)
    }

    func testDeletingASessionQueuesOneDeletePerAttemptedFix() {
        let sent = (0..<3).map { _ in fixture.attempted(.locationStream) }
        let unsent = store.create(type: .locationStream)
        XCTAssertEqual(store.deleteEverywhere(sent + [unsent]).count, 3)
        XCTAssertEqual(fixture.allEvents.count, 3)
    }

    func testAnEventOfADeletedTripChangesOnThisPhoneOnly() {
        let trip = fixture.trips.startTrip(named: "Kyoto")
        let note = fixture.attempted(.note, text: "Old")
        let photo = fixture.attempted(.photo, text: "Caption")
        fixture.trips.markDeleted(trip.id)

        XCTAssertNil(store.edit(note, text: "New"))
        XCTAssertEqual(note.text, "New")
        XCTAssertTrue(store.deleteEverywhere([photo]).isEmpty)
        XCTAssertEqual(fixture.allEvents.map(\.id), [note.id], "nothing is queued for a trip the server deleted")
    }

    func testTripMarkersCannotBeDeletedEverywhere() {
        let start = fixture.attempted(.tripStart, text: "Kyoto")
        XCTAssertEqual(store.deleteEverywhere([start]).count, 0)
        XCTAssertNotNil(store.event(withId: start.id))
    }

    // MARK: Housekeeping

    func testDeliveredRevisionsAreClearedAtLaunch() {
        let note = fixture.attempted(.note, text: "Old")
        let delivered = store.edit(note, text: "New")
        delivered?.status = .sent
        let waiting = store.edit(note, text: "Newer")

        store.removeDeliveredRevisions()

        XCTAssertEqual(Set(fixture.allEvents.map(\.id)), Set([note.id, waiting?.id].compactMap { $0 }))
    }
}
