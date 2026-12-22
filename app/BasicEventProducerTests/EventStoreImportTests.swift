import XCTest
@testable import BasicEventProducer

/// Events made from another source's records: a given id, kept on a second
/// create with that id, and no phone state for an event another device
/// recorded.
@MainActor
final class EventStoreImportTests: XCTestCase {
    private var fixture: StoreFixture!
    private var store: EventStore { fixture.store }

    override func setUp() async throws {
        fixture = try StoreFixture()
    }

    override func tearDown() async throws {
        fixture = nil
    }

    func testCreateStoresTheGivenId() throws {
        let id = UUID()
        let event = store.create(id: id, type: .note, text: "Swim")
        XCTAssertEqual(event.id, id)
        XCTAssertEqual(try XCTUnwrap(store.event(withId: id)).text, "Swim")
    }

    func testASecondCreateWithTheSameIdReturnsTheStoredEventUnchanged() {
        let id = UUID()
        let first = store.create(id: id, type: .note, createdAt: Date(timeIntervalSince1970: 1_000), text: "Swim")
        first.status = .sent
        first.sentAt = Date(timeIntervalSince1970: 2_000)
        store.save()

        let second = store.create(id: id, type: .note, createdAt: Date(timeIntervalSince1970: 3_000), text: "Run")

        XCTAssertEqual(second.id, id)
        XCTAssertEqual(second.text, "Swim")
        XCTAssertEqual(second.createdAt, Date(timeIntervalSince1970: 1_000))
        XCTAssertEqual(second.status, .sent, "a sent event is not queued again")
        XCTAssertEqual(second.sentAt, Date(timeIntervalSince1970: 2_000))
        XCTAssertEqual(fixture.allEvents.count, 1)
    }

    func testEventsWithoutAGivenIdGetTheirOwn() {
        let first = store.create(type: .note, text: "One")
        let second = store.create(type: .note, text: "Two")
        XCTAssertNotEqual(first.id, second.id)
        XCTAssertEqual(fixture.allEvents.count, 2)
    }

    // MARK: Device context

    func testAnEventAnotherDeviceRecordedCarriesNoDeviceBlock() {
        XCTAssertTrue(fixture.settings.attachDeviceContext)
        let captured = store.create(type: .locationStream, metadata: ["latitude": .double(35.6)])
        let recorded = store.create(type: .locationStream, metadata: ["latitude": .double(35.6)],
                                    capturedHere: false)

        XCTAssertNotNil(captured.metadata["device"])
        XCTAssertEqual(recorded.metadata, ["latitude": .double(35.6)])
    }
}
