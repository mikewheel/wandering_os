import XCTest
@testable import BasicEventProducer

/// PRD §4.1: unsent work stays prominent, sent history tucks away — the
/// status partitioning and delete-offset mapping behind the Outbox sections.
final class OutboxSectioningTests: XCTestCase {

    private func event(_ status: EventStatus, type: EventType = .note, trip: UUID? = nil) -> Event {
        let event = Event(type: type, tripId: trip)
        event.status = status
        return event
    }

    private func session(_ statuses: [EventStatus], id: String = "session") -> StreamSessionGroup {
        StreamSessionGroup(id: id, events: statuses.map { event($0, type: .locationStream) })
    }

    // MARK: Row-level status

    func testSingleRowStatusIsTheEventStatus() {
        XCTAssertEqual(OutboxSectioning.status(of: .single(event(.failed))), .failed)
        XCTAssertEqual(OutboxSectioning.status(of: .single(event(.sent))), .sent)
    }

    func testSessionRowStatusIsTheWorstOfAggregate() {
        XCTAssertEqual(OutboxSectioning.status(of: .session(session([.sent, .pending]))), .pending)
        XCTAssertEqual(OutboxSectioning.status(of: .session(session([.sent, .sent]))), .sent)
    }

    // MARK: Partitioning (active work vs sent history)

    func testPartitionSplitsSentFromUnsentPreservingOrder() {
        let pending = event(.pending)
        let sentA = event(.sent)
        let failed = event(.failed)
        let sentB = event(.sent)
        let sending = event(.sending)
        let rows: [OutboxRow] = [.single(pending), .single(sentA), .single(failed),
                                 .single(sentB), .single(sending)]

        let partition = OutboxSectioning.partition(rows)

        XCTAssertEqual(partition.active.map(\.id),
                       [pending.id.uuidString, failed.id.uuidString, sending.id.uuidString])
        XCTAssertEqual(partition.sent.map(\.id),
                       [sentA.id.uuidString, sentB.id.uuidString])
    }

    func testPartiallySentSessionStaysActive() {
        let rows: [OutboxRow] = [.session(session([.sent, .pending]))]
        let partition = OutboxSectioning.partition(rows)
        XCTAssertEqual(partition.active.count, 1)
        XCTAssertTrue(partition.sent.isEmpty)
    }

    func testFullySentSessionIsTucked() {
        let rows: [OutboxRow] = [.session(session([.sent, .sent, .sent]))]
        let partition = OutboxSectioning.partition(rows)
        XCTAssertTrue(partition.active.isEmpty)
        XCTAssertEqual(partition.sent.count, 1)
    }

    func testPartitionOfNoRowsIsEmpty() {
        let partition = OutboxSectioning.partition([])
        XCTAssertTrue(partition.active.isEmpty)
        XCTAssertTrue(partition.sent.isEmpty)
    }

    func testADeletedTripsRowsAreAllTucked() {
        let rows: [OutboxRow] = [.single(event(.pending)), .session(session([.sent, .failed])),
                                 .single(event(.sent)), .single(event(.sending))]
        let partition = OutboxSectioning.partition(rows, tripDeleted: true)
        XCTAssertTrue(partition.active.isEmpty, "none of them is sent any more")
        XCTAssertEqual(partition.sent.map(\.id), rows.map(\.id))
    }

    // MARK: Delete-offset mapping (offsets index the SAME array a section renders)

    func testEventsAtOffsetsResolveSinglesAndExpandSessions() {
        let a = event(.pending)
        let fixes = session([.sent, .sent], id: "s1")
        let b = event(.failed)
        let rows: [OutboxRow] = [.single(a), .session(fixes), .single(b)]

        let hit = OutboxSectioning.events(at: IndexSet([1, 2]), in: rows)

        XCTAssertEqual(hit.map(\.id), fixes.events.map(\.id) + [b.id])
    }

    func testEventsAtSingleOffsetResolvesOneEvent() {
        let a = event(.pending)
        let b = event(.failed)
        let rows: [OutboxRow] = [.single(a), .single(b)]
        XCTAssertEqual(OutboxSectioning.events(at: IndexSet(integer: 0), in: rows).map(\.id), [a.id])
    }

    func testEventsAtOutOfRangeOffsetsAreIgnored() {
        let rows: [OutboxRow] = [.single(event(.pending))]
        XCTAssertTrue(OutboxSectioning.events(at: IndexSet(integer: 5), in: rows).isEmpty)
    }

    // MARK: Event counting ("Sent · N" counts events, not rows)

    func testEventCountExpandsSessionRows() {
        let rows: [OutboxRow] = [.single(event(.sent)), .session(session([.sent, .sent, .sent]))]
        XCTAssertEqual(OutboxSectioning.eventCount(of: rows), 4)
    }

    func testEventCountOfNoRowsIsZero() {
        XCTAssertEqual(OutboxSectioning.eventCount(of: []), 0)
    }

    // MARK: What a row says about a failure

    @MainActor
    func testARowSaysWhyAnEditWasRefusedAndWhyATripsDeletionHasNotGoneOut() {
        func problem(_ type: EventType, isRejected: Bool) -> String? {
            let event = event(.failed, type: type)
            event.isRejected = isRejected
            event.lastError = "The server's reason"
            return EventRow(event: event).problem
        }
        XCTAssertEqual(problem(.tripDelete, isRejected: false), "The server's reason", "the whole trip waits for it")
        XCTAssertEqual(problem(.tripDelete, isRejected: true), "The server's reason")
        XCTAssertEqual(problem(.eventEdit, isRejected: true), "The server's reason")
        XCTAssertNil(problem(.eventEdit, isRejected: false), "it is sent again by itself")
        XCTAssertNil(problem(.note, isRejected: true))
    }

    // MARK: A deleted trip

    /// Its unsent edits and deletions leave "Edits and deletions" for its own
    /// section, and none of its events counts as pending or goes out with
    /// "Send all".
    func testADeletedTripKeepsItsUnsentChangesAndLeavesThePendingCount() {
        let deleted = UUID()
        let live = UUID()
        let photo = event(.failed, type: .photo, trip: deleted)
        let unsentEdit = event(.pending, type: .eventEdit, trip: deleted)
        let sentEdit = event(.sent, type: .eventDelete, trip: deleted)
        let note = event(.pending, type: .note, trip: live)
        let liveEdit = event(.failed, type: .eventEdit, trip: live)
        let untripped = event(.sent, type: .note)
        let events = [photo, unsentEdit, sentEdit, note, liveEdit, untripped]

        XCTAssertEqual(OutboxContents.captures(in: events, deletedTrips: [deleted]).map(\.id),
                       [photo, unsentEdit, note, untripped].map(\.id))
        XCTAssertEqual(OutboxContents.changes(in: events, deletedTrips: [deleted]).map(\.id), [liveEdit.id])
        XCTAssertEqual(OutboxContents.pendingCount(in: events, deletedTrips: [deleted]), 2)

        XCTAssertEqual(OutboxContents.captures(in: events, deletedTrips: []).map(\.id),
                       [photo, note, untripped].map(\.id))
        XCTAssertEqual(OutboxContents.changes(in: events, deletedTrips: []).map(\.id),
                       [unsentEdit, liveEdit].map(\.id))
        XCTAssertEqual(OutboxContents.pendingCount(in: events, deletedTrips: []), 4)
    }

    /// The deletion of a trip stands among the edits and deletions, not in the
    /// trip's own section, and "Send all" sends it unless the server refused it.
    func testATripsDeletionIsListedAsAChangeUntilTheServerHasIt() {
        let deleted = UUID()
        let note = event(.pending, type: .note, trip: deleted)
        let waiting = event(.failed, type: .tripDelete, trip: deleted)
        let refused = event(.failed, type: .tripDelete, trip: UUID())
        refused.isRejected = true
        let accepted = event(.sent, type: .tripDelete, trip: UUID())
        let events = [note, waiting, refused, accepted]

        XCTAssertEqual(OutboxContents.captures(in: events, deletedTrips: [deleted]).map(\.id), [note.id])
        XCTAssertEqual(OutboxContents.changes(in: events, deletedTrips: [deleted]).map(\.id), [waiting, refused].map(\.id))
        XCTAssertEqual(OutboxContents.pendingCount(in: events, deletedTrips: [deleted]), 1)
        XCTAssertEqual(OutboxContents.pendingCount(in: [refused, accepted], deletedTrips: []), 0)
    }
}
