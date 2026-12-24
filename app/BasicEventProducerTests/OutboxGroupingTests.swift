import XCTest
@testable import BasicEventProducer

/// How the Outbox collapses the fixes of a tracking session into rows (PRD §4.2).
final class OutboxGroupingTests: XCTestCase {

    private func fixes(_ count: Int, session: UUID?) -> [Event] {
        (0..<count).map { _ in Event(type: .locationStream, streamSessionId: session) }
    }

    /// The events behind each row.
    private func contents(_ rows: [OutboxRow]) -> [[UUID]] {
        rows.map { OutboxSectioning.events(of: $0).map(\.id) }
    }

    func testTheFixesOfASessionShareARow() {
        let session = fixes(3, session: UUID())
        XCTAssertEqual(contents(OutboxGrouping.rows(for: session)), [session.map(\.id)])
    }

    func testFixesWithoutASessionShareARow() {
        let legacy = fixes(3, session: nil)
        XCTAssertEqual(contents(OutboxGrouping.rows(for: legacy)), [legacy.map(\.id)])
    }

    func testEachSessionHasItsOwnRow() {
        let later = fixes(2, session: UUID()), earlier = fixes(2, session: UUID())
        let rows = OutboxGrouping.rows(for: later + earlier)
        XCTAssertEqual(contents(rows), [later.map(\.id), earlier.map(\.id)])
        XCTAssertEqual(Set(rows.map(\.id)).count, 2)
    }

    /// The list finds a row by its id, so two rows with one id show the same
    /// fixes, and a swipe on one of them deletes those of the other.
    func testTheRowsOfASessionSplitByANoteHaveTheirOwnIds() {
        let session = UUID()
        let later = fixes(2, session: session), note = Event(type: .note), earlier = fixes(3, session: session)
        let rows = OutboxGrouping.rows(for: later + [note] + earlier)
        XCTAssertEqual(contents(rows), [later.map(\.id), [note.id], earlier.map(\.id)])
        XCTAssertEqual(Set(rows.map(\.id)).count, 3)
    }

    func testARowKeepsItsIdAsFixesJoinIt() {
        let session = UUID()
        let before = fixes(2, session: session)
        let after = fixes(1, session: session) + before
        XCTAssertEqual(OutboxGrouping.rows(for: after).map(\.id), OutboxGrouping.rows(for: before).map(\.id))
    }
}
