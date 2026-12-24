import XCTest
@testable import BasicEventProducer

/// An event on the phone shows what the server has, with the phone's own edits
/// that are still on their way on top. A refused or discarded edit goes back.
@MainActor
final class ServerValuesTests: XCTestCase {
    private var fixture: StoreFixture!
    private var producer: EventProducer!
    /// Status returned for a request, by its envelopes. Throwing means a network error.
    private var reply: ([[String: Any]]) throws -> Int = { _ in 202 }
    /// Runs while the next request is on its way, then clears.
    private var onItsWay: (() async throws -> Void)?
    /// The ids of the events the server has. It calls one that comes again a duplicate.
    private var received: Set<String> = []
    /// Envelopes of every request, in order.
    private var requests: [[[String: Any]]] = []

    private var store: EventStore { fixture.store }

    /// Captured times have more digits than the milliseconds on the wire.
    private let taken = Date(timeIntervalSince1970: 1_782_000_000.123_456)
    private let earlier = Date(timeIntervalSince1970: 1_781_999_940.5)
    private let noZones = ZoneFilter(zones: [])
    /// A fix as `LocationService` records it.
    private let fix: [String: JSONValue] = [
        "latitude": 35.003921348, "longitude": 135.778442190, "horizontalAccuracy": 8.5, "altitude": 41.2,
        "verticalAccuracy": 3.5, "timestamp": "2026-06-21T00:10:00.000Z", "speed": 1.25, "course": 90.5,
    ]

    override func setUp() async throws {
        fixture = try StoreFixture()
        fixture.settings.produceURLString = "https://example.test/v1/produce"
        producer = EventProducer(settings: fixture.settings, store: store,
                                 network: { NetworkStatus(isOnline: true, isExpensive: false) },
                                 transport: { [unowned self] _, body, _ in try await respond(to: body) })
    }

    override func tearDown() async throws {
        producer = nil
        fixture = nil
    }

    /// Answers as `POST /v1/produce` does.
    private func respond(to body: Data) async throws -> (Data, URLResponse) {
        let envelopes = try Self.envelopes(in: body)
        requests.append(envelopes)
        let hook = onItsWay
        onItsWay = nil
        try await hook?()
        let status = try reply(envelopes)
        guard status == 202 else { return (Data(#"{"error":"no"}"#.utf8), HTTPURLResponse.stub(status)) }
        let ids = envelopes.compactMap { $0["eventId"] as? String }
        let duplicates = ids.filter { !received.insert($0).inserted }.count
        let answer: [String: Any] = ids.count == 1
            ? ["eventId": ids[0], "duplicate": duplicates == 1, "seq": "01"]
            : ["accepted": ids.count - duplicates, "duplicates": duplicates]
        return (try JSONSerialization.data(withJSONObject: answer), HTTPURLResponse.stub(status))
    }

    /// The `event` or `events` part of a multipart body.
    private static func envelopes(in body: Data) throws -> [[String: Any]] {
        let parts = String(decoding: body, as: UTF8.self).components(separatedBy: "\r\n\r\n")
        let json = try XCTUnwrap(parts.dropFirst().first?.components(separatedBy: "\r\n").first)
        let object = try JSONSerialization.jsonObject(with: Data(json.utf8))
        if let batch = object as? [[String: Any]] { return batch }
        return [try XCTUnwrap(object as? [String: Any])]
    }

    // MARK: What the event shows

    /// What an edit can change on a note, and what depends on it.
    private struct Shown: Equatable {
        var text: String?
        var characters: JSONValue?
        var createdAt: Date
        /// The entries of the fix, with the readings an edit of the place drops.
        var fix: [String: JSONValue]
    }

    private func shown(_ event: Event) -> Shown {
        Shown(text: event.text, characters: event.metadata["characterCount"], createdAt: event.createdAt,
              fix: event.metadata.filter { PlaceEdit.fixKeys.contains($0.key) })
    }

    /// The values after these edits, the oldest first.
    private func values(of captured: Shown, after edits: [EventChanges]) -> Shown {
        edits.reduce(into: captured) { shown, edit in
            if let text = edit.text { (shown.text, shown.characters) = (text, .int(text.count)) }
            if let createdAt = edit.createdAt { shown.createdAt = createdAt }
            if case .at(let latitude, let longitude)? = edit.place {
                shown.fix = ["latitude": .double(latitude), "longitude": .double(longitude)]
            } else if edit.place == .nowhere {
                shown.fix = [:]
            }
        }
    }

    private func sentNote(_ text: String = "Lunch") -> Event {
        let note = store.create(type: .note, createdAt: taken, text: text,
                                metadata: fix.merging(NoteMetrics.metadata(for: text)) { $1 })
        note.status = .sent
        note.lastAttemptAt = Date()
        store.save()
        return note
    }

    /// A note whose upload ended without an answer. `arrived`: the server has
    /// it, as it was then.
    private func unconfirmedNote(arrived: Bool = false) -> Event {
        let note = sentNote()
        note.status = .failed
        if arrived { received.insert(note.wireID) }
        return note
    }

    private func revise(_ event: Event, _ changes: EventChanges,
                        file: StaticString = #filePath, line: UInt = #line) throws -> Event {
        try XCTUnwrap(store.revise(event, changes, zones: noZones), "no edit was queued", file: file, line: line)
    }

    // MARK: One edit and two, accepted, refused and discarded in both orders

    private enum Fate: CaseIterable { case accepted, refused, discarded }

    private func settle(_ edit: Event, as fate: Fate) async {
        switch fate {
        case .accepted, .refused:
            reply = { _ in fate == .accepted ? 202 : 400 }
            await producer.send(edit)
        case .discarded:
            store.delete(edit)
        }
    }

    private let edits: [(name: String, first: EventChanges, second: EventChanges)] = [
        ("text", EventChanges(text: "Noodles"), EventChanges(text: "Noodles by the river")),
        ("time", EventChanges(createdAt: Date(timeIntervalSince1970: 1_781_990_000.25)),
         EventChanges(createdAt: Date(timeIntervalSince1970: 1_781_980_000.5))),
        ("place", EventChanges(place: .at(latitude: 35.011636, longitude: 135.768029)), EventChanges(place: .nowhere)),
        ("everything", EventChanges(text: "Tea", createdAt: Date(timeIntervalSince1970: 1_781_970_000), place: .nowhere),
         EventChanges(text: "Green tea", createdAt: Date(timeIntervalSince1970: 1_781_960_000),
                      place: .at(latitude: 35.0394, longitude: 135.7292))),
    ]

    func testOneEditIsKeptOnceAcceptedAndGoesBackOtherwise() async throws {
        for edit in edits.flatMap({ [$0.first, $0.second] }) {
            for fate in Fate.allCases {
                let note = sentNote()
                let captured = shown(note)
                XCTAssertNil(note.serverValuesJSON)
                let queued = try revise(note, edit)
                XCTAssertEqual(shown(note), values(of: captured, after: [edit]), "waiting \(edit)")
                XCTAssertEqual(note.serverValues, ServerValues(text: .init(value: captured.text),
                                                               createdAt: .init(value: captured.createdAt),
                                                               fix: .init(value: captured.fix)))

                await settle(queued, as: fate)

                XCTAssertEqual(shown(note), values(of: captured, after: fate == .accepted ? [edit] : []),
                               "\(fate) \(edit)")
                XCTAssertEqual(note.serverValuesJSON == nil, fate != .refused,
                               "kept while the refused edit can still be sent again")
            }
        }
    }

    /// Every pair of edits, of the same fields and of different ones. The event
    /// shows the edits that were neither refused nor discarded, in the order
    /// they were made, whichever is settled first.
    func testTwoEditsSettledInEitherOrder() async throws {
        for (older, newer) in edits.flatMap({ older in edits.map { (older, $0) } }) {
            for (olderFate, newerFate) in Fate.allCases.flatMap({ first in Fate.allCases.map { (first, $0) } }) {
                for olderFirst in [true, false] {
                    let note = sentNote()
                    let captured = shown(note)
                    let queued = [try revise(note, older.first), try revise(note, newer.second)]
                    let changes = [older.first, newer.second]
                    var fates: [Fate?] = [nil, nil]
                    for index in olderFirst ? [0, 1] : [1, 0] {
                        fates[index] = [olderFate, newerFate][index]
                        await settle(queued[index], as: [olderFate, newerFate][index])
                        let kept = zip(changes, fates).filter { $0.1 == nil || $0.1 == .accepted }.map(\.0)
                        XCTAssertEqual(shown(note), values(of: captured, after: kept),
                                       "\(older.name) \(olderFate), then \(newer.name) \(newerFate), after \(index)")
                    }
                    XCTAssertEqual(note.serverValuesJSON == nil, !fates.contains(.refused))
                    store.delete(queued.filter(\.isStored))
                }
            }
        }
    }

    // MARK: A trip's name

    func testARenamedTripFollowsItsTripStart() async throws {
        for fates in Fate.allCases.flatMap({ first in Fate.allCases.map { [first, $0] } }) {
            for order in [[0, 1], [1, 0]] {
                let trip = fixture.trips.startTrip(named: "Kyto", publishWhileLive: true)
                let start = fixture.attempted(.tripStart, text: "Kyto")
                let names = ["Kyoto", "Kyoto in July"]
                let queued = [try revise(start, EventChanges(text: names[0])), try revise(start, EventChanges(text: names[1]))]
                fixture.trips.endTrip()
                XCTAssertEqual(fixture.trips.name(for: trip.id), names[1])

                var settled: [Int: Fate] = [:]
                for index in order {
                    settled[index] = fates[index]
                    await settle(queued[index], as: fates[index])
                    let expected = [1, 0].first { settled[$0] == nil || settled[$0] == .accepted }.map { names[$0] } ?? "Kyto"
                    let step = "\(fates) in the order \(order), after \(index)"
                    XCTAssertEqual(start.text, expected, step)
                    XCTAssertEqual(start.metadata["name"], .string(expected), step)
                    XCTAssertEqual(fixture.trips.name(for: trip.id), expected, step)
                }
                XCTAssertEqual(TripManager(defaults: fixture.defaults).name(for: trip.id), start.text,
                               "the name outlives a relaunch")
            }
        }
    }

    // MARK: How an edit goes out

    /// The server refuses a batch whole. Only the answer to an edit sent alone
    /// decides about that edit.
    func testARefusedBatchLeavesEveryEditToItsOwnAnswer() async throws {
        let note = sentNote()
        let other = sentNote("Dinner")
        let captured = shown(note)
        let moved = EventChanges(createdAt: earlier)
        let bad = try revise(note, moved)
        let good = try revise(note, EventChanges(text: "Noodles"))
        let unrelated = try revise(other, EventChanges(text: "Late dinner"))
        var duringEachRequest: [Shown] = []
        reply = { [unowned self] envelopes in
            duringEachRequest.append(shown(note))
            return envelopes.contains { ($0["meta"] as? [String: Any])?["newCreatedAt"] != nil } ? 400 : 202
        }

        await producer.resendDue()

        XCTAssertEqual(requests.map(\.count), [3, 1, 1, 1])
        let both = values(of: captured, after: [moved, EventChanges(text: "Noodles")])
        let textOnly = values(of: captured, after: [EventChanges(text: "Noodles")])
        XCTAssertEqual(duringEachRequest, [both, both, textOnly, textOnly])
        XCTAssertEqual(shown(note), textOnly)
        XCTAssertEqual(other.text, "Late dinner")
        XCTAssertTrue(bad.isRejected)
        XCTAssertEqual([bad, good, unrelated].map(\.status), [.failed, .sent, .sent])
    }

    func testARefusedEditComesBackOnceItIsSentAgainAndAccepted() async throws {
        let note = sentNote()
        let captured = shown(note)
        let change = EventChanges(text: "Noodles", createdAt: earlier, place: .nowhere)
        let edit = try revise(note, change)
        await settle(edit, as: .refused)
        XCTAssertEqual(shown(note), captured)
        XCTAssertEqual(edit.lastError, "no", "the server's reason stays with the edit")

        var whileSending: Shown?
        reply = { [unowned self] _ in
            whileSending = shown(note)
            return 202
        }
        await producer.send(edit)

        XCTAssertEqual(whileSending, captured)
        XCTAssertEqual(shown(note), values(of: captured, after: [change]))
        XCTAssertNil(note.serverValuesJSON)
    }

    /// "Send all" puts a refused edit into a batch with the others again.
    func testARefusedEditStaysOffWhileItsBatchIsRefusedAgain() async throws {
        let note = sentNote()
        let refused = try revise(note, EventChanges(text: "Noodles"))
        await settle(refused, as: .refused)
        let waiting = try revise(note, EventChanges(place: .nowhere))
        requests = []
        var texts: [String?] = []
        reply = { envelopes in
            texts.append(note.text)
            return envelopes.contains { $0["text"] is String } ? 400 : 202
        }

        await producer.flushPending()

        XCTAssertEqual(requests.map(\.count), [2, 1, 1])
        XCTAssertEqual(texts, ["Lunch", "Lunch", "Lunch"])
        XCTAssertEqual(note.text, "Lunch")
        XCTAssertEqual(note.place, .nowhere)
        XCTAssertEqual([refused, waiting].map(\.status), [.failed, .sent])
    }

    /// Attempts that end without a verdict on the edit, which is then tried again.
    private let failures: [() throws -> Int] = [{ throw URLError(.notConnectedToInternet) }, { 503 }, { 401 }]

    func testAnEditThatDidNotGetThroughStaysOnTop() async throws {
        let note = sentNote()
        let captured = shown(note)
        let change = EventChanges(text: "Noodles")
        let edit = try revise(note, change)
        for failure in failures {
            reply = { _ in try failure() }
            await producer.send(edit)
            XCTAssertEqual(edit.status, .failed)
            XCTAssertEqual(shown(note), values(of: captured, after: [change]))
        }
    }

    func testARefusedEditThatDoesNotGetThroughAgainWaitsAndShows() async throws {
        for failure in failures {
            let note = sentNote()
            let captured = shown(note)
            let change = EventChanges(text: "Noodles", createdAt: earlier, place: .nowhere)
            let edit = try revise(note, change)
            await settle(edit, as: .refused)
            XCTAssertEqual(shown(note), captured)

            reply = { _ in try failure() }
            await producer.send(edit)

            XCTAssertEqual(edit.status, .failed)
            XCTAssertFalse(edit.isRejected, "it goes out again by itself")
            XCTAssertEqual(shown(note), values(of: captured, after: [change]))
        }
    }

    /// "Send all" puts a refused edit into a batch. The batch is refused, and
    /// then the network goes before every event of it has had its own answer.
    func testARefusedEditThatItsBatchLeftBehindWaitsAndShows() async throws {
        let other = sentNote("Dinner"), note = sentNote()
        let captured = shown(note)
        let change = EventChanges(text: "Noodles")
        let first = try revise(other, EventChanges(text: "Late dinner"))
        let refused = try revise(note, change)
        await settle(refused, as: .refused)
        requests = []
        reply = { envelopes in
            guard envelopes.count > 1 else { throw URLError(.notConnectedToInternet) }
            return 400
        }

        await producer.flushPending()

        XCTAssertEqual(requests.map { $0.map { $0["eventId"] as? String } },
                       [[first.wireID, refused.wireID], [first.wireID]])
        XCTAssertEqual(refused.status, .failed)
        XCTAssertFalse(refused.isRejected, "it goes out again by itself")
        XCTAssertEqual(shown(note), values(of: captured, after: [change]))
    }

    func testAnEditDiscardedOnItsWayAndThenAcceptedShows() async throws {
        let note = sentNote()
        let captured = shown(note)
        let change = EventChanges(text: "Noodles", createdAt: earlier)
        let edit = try revise(note, change)
        let later = try revise(note, EventChanges(place: .nowhere))
        var afterDiscard: Shown?
        reply = { [unowned self] _ in
            store.delete(edit)
            afterDiscard = shown(note)
            return 202
        }

        await producer.send(edit)

        XCTAssertEqual(afterDiscard, values(of: captured, after: [EventChanges(place: .nowhere)]))
        XCTAssertEqual(shown(note), values(of: captured, after: [change, EventChanges(place: .nowhere)]),
                       "the server has the edit after all")
        await settle(later, as: .discarded)
        XCTAssertEqual(shown(note), values(of: captured, after: [change]))
    }

    func testTheOnlyEditDiscardedOnItsWayAndThenAcceptedShows() async throws {
        let note = sentNote()
        let captured = shown(note)
        let change = EventChanges(text: "Noodles", place: .nowhere)
        let edit = try revise(note, change)
        var afterDiscard: Shown?
        reply = { [unowned self] _ in
            store.delete(edit)
            afterDiscard = shown(note)
            return 202
        }

        await producer.send(edit)

        XCTAssertEqual(afterDiscard, captured)
        XCTAssertEqual(shown(note), values(of: captured, after: [change]), "the server has the edit after all")
        XCTAssertNil(note.serverValuesJSON)
    }

    /// The server keeps the newer edit, whichever of the two it accepts first.
    func testAnOlderEditDiscardedOnItsWayLeavesTheNewerOne() async throws {
        for status in [202, 400, 503] {
            for isNewerFirst in [true, false] {
                let note = sentNote()
                let captured = shown(note)
                let newer = EventChanges(text: "Tea", place: .nowhere)
                let older = try revise(note, EventChanges(text: "Noodles", createdAt: earlier))
                if isNewerFirst { await settle(try revise(note, newer), as: .accepted) }
                onItsWay = { [unowned self] in
                    store.delete(older)
                    if !isNewerFirst { await settle(try revise(note, newer), as: .accepted) }
                    reply = { _ in status }
                }

                await producer.send(older)

                let kept = status == 202 ? [EventChanges(createdAt: earlier), newer] : [newer]
                XCTAssertEqual(shown(note), values(of: captured, after: kept), "\(status), newer first: \(isNewerFirst)")
                XCTAssertNil(note.serverValuesJSON)
            }
        }
    }

    // MARK: An event whose upload is unconfirmed

    private let question = EventChanges(text: "@bot what bird is this?",
                                        createdAt: Date(timeIntervalSince1970: 1_781_990_000.25), place: .nowhere)

    /// The last request carried this event with the changes of `question`.
    private func assertLastRequestAsks(_ event: Event, file: StaticString = #filePath, line: UInt = #line) throws {
        let envelope = try XCTUnwrap(requests.last?.first, file: file, line: line)
        XCTAssertEqual(envelope["eventId"] as? String, event.wireID, file: file, line: line)
        XCTAssertEqual(envelope["text"] as? String, "@bot what bird is this?", file: file, line: line)
        XCTAssertEqual(envelope["createdAt"] as? String, "2026-06-20T21:13:20.250Z", file: file, line: line)
        let meta = try XCTUnwrap(envelope["meta"] as? [String: Any], file: file, line: line)
        XCTAssertEqual(meta["characterCount"] as? Int, 23, file: file, line: line)
        XCTAssertEqual(PlaceEdit.fixKeys.filter { meta[$0] != nil }, [], file: file, line: line)
    }

    /// The owner can have taken out a place or a sentence, or added a question
    /// to `@bot`, which reads events and not their edits.
    func testAnUnconfirmedEventGoesOutAsThePhoneShowsIt() async throws {
        let note = unconfirmedNote()
        _ = try revise(note, question)
        await producer.send(note)
        try assertLastRequestAsks(note)
    }

    /// The edit goes out ahead of the event, which takes the change along too.
    func testAnEventEditedDuringAPassGoesOutAsThePhoneShowsIt() async throws {
        let first = unconfirmedNote(), note = unconfirmedNote()
        first.createdAt = earlier
        onItsWay = { [unowned self] in _ = try revise(note, question) }
        await producer.flushPending()
        XCTAssertEqual(requests.map { $0.first?["type"] as? String }, ["note", "event_edit", "note"])
        try assertLastRequestAsks(note)
    }

    /// The server stores the first copy of an event that reaches it. One sent
    /// ahead of its edit takes the change along, unless an earlier attempt had
    /// arrived without it.
    func testAnEventSentAheadOfItsEditShowsWhatTheServerStored() async throws {
        for arrived in [false, true] {
            for fate in Fate.allCases {
                let note = unconfirmedNote(arrived: arrived)
                let captured = shown(note)
                let change = EventChanges(text: "Noodles", createdAt: earlier, place: .nowhere)
                let edit = try revise(note, change)
                reply = { _ in 202 }
                await producer.send(note)
                XCTAssertEqual(note.status, .sent)
                XCTAssertEqual(shown(note), values(of: captured, after: [change]), "the edit still waits")

                await settle(edit, as: fate)

                let isKept = fate == .accepted || !arrived
                XCTAssertEqual(shown(note), values(of: captured, after: isKept ? [change] : []),
                               "\(fate), arrived before: \(arrived)")
                XCTAssertEqual(note.serverValuesJSON == nil, fate != .refused)
            }
        }
    }

    /// The server also refuses an edit of an event it does not have, for a time
    /// ahead of its clock. The event goes out with the change all the same, and
    /// its own answer tells whether the server has it.
    func testAnEditRefusedAheadOfItsEventStaysOnItUntilTheEventIsConfirmed() async throws {
        for arrived in [false, true] {
            let note = unconfirmedNote(arrived: arrived)
            let captured = shown(note)
            let edit = try revise(note, question)
            var afterRefusal: Shown?
            reply = { [unowned self] envelopes in
                if envelopes[0]["type"] as? String == "event_edit" { return 400 }
                afterRefusal = shown(note)
                return 202
            }

            await producer.flushPending()

            XCTAssertTrue(edit.isRejected)
            XCTAssertEqual(afterRefusal, values(of: captured, after: [question]))
            try assertLastRequestAsks(note)
            for _ in 0..<2 {
                XCTAssertEqual(shown(note), values(of: captured, after: arrived ? [] : [question]), "arrived before: \(arrived)")
                store.delete(edit)
            }
            XCTAssertNil(note.serverValuesJSON)
        }
    }

    /// The request on its way does not carry the change, and the next one does.
    func testAnEditRefusedWhileItsEventIsOnItsWayStaysOnItUntilTheEventIsConfirmed() async throws {
        for status in [202, 503] {
            let note = unconfirmedNote()
            let captured = shown(note)
            onItsWay = { [unowned self] in
                await settle(try revise(note, question), as: .refused)
                reply = { _ in status }
            }

            await producer.send(note)

            XCTAssertEqual(shown(note), values(of: captured, after: status == 202 ? [] : [question]), "\(status)")
            guard status == 503 else { continue }
            await producer.send(note)
            try assertLastRequestAsks(note)
        }
    }

    func testAnEditDiscardedWhileItsEventIsOnItsWayShowsIfTheServerStoredIt() async throws {
        for status in [202, 503] {
            let note = unconfirmedNote()
            let captured = shown(note)
            let change = EventChanges(text: "Noodles", createdAt: earlier, place: .nowhere)
            let edit = try revise(note, change)
            var afterDiscard: Shown?
            onItsWay = { [unowned self] in
                store.delete(edit)
                afterDiscard = shown(note)
            }
            reply = { _ in status }

            await producer.send(note)

            XCTAssertEqual(afterDiscard, captured)
            XCTAssertEqual(shown(note), values(of: captured, after: status == 202 ? [change] : []), "\(status)")
            XCTAssertNil(note.serverValuesJSON, "\(status)")
        }
    }

    /// The server puts an accepted edit over the values it stored the event
    /// with, each field on its own.
    func testAnEditAcceptedWhileItsEventIsOnItsWayStays() async throws {
        let carried = EventChanges(text: "Noodles", createdAt: earlier, place: .nowhere)
        for accepted in [EventChanges(text: "Tea"),
                         EventChanges(createdAt: Date(timeIntervalSince1970: 1_781_980_000.5)),
                         EventChanges(place: .at(latitude: 35.0394, longitude: 135.7292))] {
            for carriesAnEdit in [false, true] {
                let note = unconfirmedNote()
                let captured = shown(note)
                let waiting = carriesAnEdit ? try revise(note, carried) : nil
                reply = { _ in 202 }
                onItsWay = { [unowned self] in await producer.send(try revise(note, accepted)) }

                await producer.send(note)
                if let waiting { store.delete(waiting) }

                XCTAssertEqual(shown(note), values(of: captured, after: (carriesAnEdit ? [carried] : []) + [accepted]),
                               "\(accepted), carries an edit: \(carriesAnEdit)")
                XCTAssertNil(note.serverValuesJSON)
            }
        }
    }

    /// The first edit is accepted while the event is unconfirmed, and the event
    /// then goes out with a second edit's change. The server keeps the accepted
    /// edit over the values it stored the event with.
    func testAnEditAcceptedBeforeItsEventStaysUnderALaterOne() async throws {
        for (first, second) in [(EventChanges(text: "Tea"), EventChanges(text: "Noodles")),
                                (EventChanges(createdAt: Date(timeIntervalSince1970: 1_781_990_000.25)),
                                 EventChanges(createdAt: Date(timeIntervalSince1970: 1_781_980_000.5))),
                                (EventChanges(place: .at(latitude: 35.0394, longitude: 135.7292)), EventChanges(place: .nowhere))] {
            for fate in [Fate.refused, .discarded] {
                let note = unconfirmedNote()
                let captured = shown(note)
                await settle(try revise(note, first), as: .accepted)
                let later = try revise(note, second)
                reply = { _ in 202 }

                await producer.send(note)
                await settle(later, as: fate)

                XCTAssertEqual(shown(note), values(of: captured, after: [first]), "\(first), then \(second), \(fate)")
                XCTAssertEqual(note.serverValuesJSON == nil, fate == .discarded)
            }
        }
    }

    // MARK: Text that was not there

    func testACaptionThatIsRefusedOrClearedLeavesNoText() async throws {
        let photo = fixture.attempted(.photo)
        await settle(try revise(photo, EventChanges(text: "Harbor")), as: .refused)
        XCTAssertNil(photo.text)
        await settle(try revise(photo, EventChanges(text: "Harbor")), as: .accepted)
        XCTAssertEqual(photo.text, "Harbor")
        let cleared = try revise(photo, EventChanges(text: ""))
        XCTAssertNil(photo.text)
        await settle(cleared, as: .discarded)
        XCTAssertEqual(photo.text, "Harbor")
        await settle(try revise(photo, EventChanges(text: "")), as: .accepted)
        XCTAssertNil(photo.text)
    }

    // MARK: Relaunch, and events the server no longer has

    func testARelaunchKeepsWhatTheServerHas() async throws {
        let note = sentNote()
        let captured = shown(note)
        let id = note.id
        let edit = try revise(note, EventChanges(text: "Noodles", createdAt: earlier, place: .nowhere))
        let editID = edit.id

        fixture = StoreFixture(relaunching: fixture)
        let after = try XCTUnwrap(store.event(withId: id))
        XCTAssertEqual(after.text, "Noodles")
        store.delete(try XCTUnwrap(store.event(withId: editID)))
        XCTAssertEqual(shown(after), captured)
    }

    /// The app can end while a refused edit is sent again, alone or after its
    /// batch was refused. The next launch lets it wait.
    func testARefusedEditInterruptedByARelaunchWaitsAndShows() async throws {
        for isInBatch in [false, true] {
            let other = sentNote("Dinner"), note = sentNote()
            let captured = shown(note)
            let change = EventChanges(text: "Noodles", createdAt: earlier, place: .nowhere)
            if isInBatch { _ = try revise(other, EventChanges(text: "Late dinner")) }
            let refused = try revise(note, change)
            await settle(refused, as: .refused)
            var afterLaunch: Shown?
            reply = { [unowned self] envelopes in
                guard envelopes.count == 1 else { return 400 }
                store.resetInterruptedSends()   // as at launch
                XCTAssertEqual(refused.status, .failed)
                XCTAssertFalse(refused.isRejected, "it goes out again by itself")
                afterLaunch = shown(note)
                throw URLError(.networkConnectionLost)
            }

            await producer.flushPending()

            XCTAssertEqual(afterLaunch, values(of: captured, after: [change]), "in a batch: \(isInBatch)")
            store.delete(fixture.allEvents)
        }
    }

    /// The phone holds the only copy of an event of a deleted trip.
    func testAnEventOfADeletedTripKeepsItsChanges() throws {
        for isEditedAgain in [false, true] {
            let trip = fixture.trips.startTrip(named: "Kyoto", publishWhileLive: true)
            let note = sentNote()
            let edit = try revise(note, EventChanges(text: "Noodles"))
            fixture.trips.markDeleted(trip.id)

            if isEditedAgain {
                XCTAssertNil(store.revise(note, EventChanges(text: "Noodles by the river"), zones: noZones))
                XCTAssertNil(note.serverValuesJSON)
            }
            store.delete(edit)
            XCTAssertEqual(note.text, isEditedAgain ? "Noodles by the river" : "Noodles")
        }
    }

    func testAnEditOutlivesItsEvent() async throws {
        let note = sentNote()
        let edits = [try revise(note, EventChanges(text: "Noodles")), try revise(note, EventChanges(text: "Tea"))]
        store.delete(note)
        await settle(edits[0], as: .refused)
        await settle(edits[1], as: .accepted)
        XCTAssertEqual(edits.map(\.status), [.failed, .sent])
    }
}
