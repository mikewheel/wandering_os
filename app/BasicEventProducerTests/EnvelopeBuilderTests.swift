import XCTest
@testable import BasicEventProducer

/// PRD §3.2 / §15: the canonical envelope's wire shape, pinned by a golden
/// JSON snapshot (sorted keys make the encoding deterministic).
final class EnvelopeBuilderTests: XCTestCase {
    private let eventId = UUID(uuidString: "11111111-1111-1111-1111-111111111111")!
    private let tripId = UUID(uuidString: "22222222-2222-2222-2222-222222222222")!
    private let sessionId = UUID(uuidString: "33333333-3333-3333-3333-333333333333")!
    private let epoch = Date(timeIntervalSince1970: 0)

    // MARK: Canonical type names (snake_case on the wire)

    func testCanonicalTypeNames() {
        XCTAssertEqual(EnvelopeBuilder.canonicalType(for: .note), "note")
        XCTAssertEqual(EnvelopeBuilder.canonicalType(for: .location), "location")
        XCTAssertEqual(EnvelopeBuilder.canonicalType(for: .locationStream), "location_stream")
        XCTAssertEqual(EnvelopeBuilder.canonicalType(for: .sensorSnapshot), "sensor_snapshot")
        XCTAssertEqual(EnvelopeBuilder.canonicalType(for: .llm), "llm_exchange")
        XCTAssertEqual(EnvelopeBuilder.canonicalType(for: .tripStart), "trip_start")
        XCTAssertEqual(EnvelopeBuilder.canonicalType(for: .tripEnd), "trip_end")
        XCTAssertEqual(EnvelopeBuilder.canonicalType(for: .tripSummary), "trip_summary")
        XCTAssertEqual(EnvelopeBuilder.canonicalType(for: .tripPause), "trip_pause")
        XCTAssertEqual(EnvelopeBuilder.canonicalType(for: .tripResume), "trip_resume")
        XCTAssertEqual(EnvelopeBuilder.canonicalType(for: .eventEdit), "event_edit")
        XCTAssertEqual(EnvelopeBuilder.canonicalType(for: .eventDelete), "event_delete")
        XCTAssertEqual(EnvelopeBuilder.canonicalType(for: .tripDelete), "trip_delete")
        XCTAssertEqual(EnvelopeBuilder.canonicalType(for: .workout), "workout")
    }

    // MARK: Golden snapshots: pause, resume, edit, delete, trip delete

    private func json(type: EventType, tripId: UUID?, text: String? = nil,
                      meta: [String: JSONValue] = [:]) throws -> String {
        let envelope = EnvelopeBuilder.envelope(eventId: eventId, type: type, createdAt: epoch,
                                                tzOffsetMin: 540, tripId: tripId, text: text, meta: meta)
        return String(decoding: try EnvelopeBuilder.encode(envelope), as: UTF8.self)
    }

    func testGoldenPauseAndResume() throws {
        for (type, name) in [(EventType.tripPause, "trip_pause"), (.tripResume, "trip_resume")] {
            XCTAssertEqual(try json(type: type, tripId: tripId), """
            {"createdAt":"1970-01-01T00:00:00.000Z","eventId":"11111111-1111-1111-1111-111111111111",\
            "schema":1,"tripId":"22222222-2222-2222-2222-222222222222","type":"\(name)","tzOffsetMin":540}
            """)
        }
    }

    func testGoldenEditKeepsEmptyText() throws {
        let meta: [String: JSONValue] = ["targetEventId": .string("33333333-3333-3333-3333-333333333333")]
        XCTAssertEqual(try json(type: .eventEdit, tripId: tripId, text: "", meta: meta), """
        {"createdAt":"1970-01-01T00:00:00.000Z","eventId":"11111111-1111-1111-1111-111111111111",\
        "meta":{"targetEventId":"33333333-3333-3333-3333-333333333333"},"schema":1,"text":"",\
        "tripId":"22222222-2222-2222-2222-222222222222","type":"event_edit","tzOffsetMin":540}
        """)
    }

    func testGoldenWorkout() throws {
        let meta: [String: JSONValue] = ["activityType": .string("ride"), "distanceM": .int(18_400),
                                         "durationMin": .int(55), "endedAt": .string("1970-01-01T00:56:00.000Z"),
                                         "indoor": .bool(false), "source": .string("apple_watch")]
        XCTAssertEqual(try json(type: .workout, tripId: tripId, text: "Ride · 55 min · 18.4 km", meta: meta), """
        {"createdAt":"1970-01-01T00:00:00.000Z","eventId":"11111111-1111-1111-1111-111111111111",\
        "meta":{"activityType":"ride","distanceM":18400,"durationMin":55,"endedAt":"1970-01-01T00:56:00.000Z",\
        "indoor":false,"source":"apple_watch"},"schema":1,"text":"Ride · 55 min · 18.4 km",\
        "tripId":"22222222-2222-2222-2222-222222222222","type":"workout","tzOffsetMin":540}
        """)
    }

    func testGoldenDeleteOfAnUntrippedEvent() throws {
        let meta: [String: JSONValue] = ["targetEventId": .string("33333333-3333-3333-3333-333333333333")]
        XCTAssertEqual(try json(type: .eventDelete, tripId: nil, meta: meta), """
        {"createdAt":"1970-01-01T00:00:00.000Z","eventId":"11111111-1111-1111-1111-111111111111",\
        "meta":{"targetEventId":"33333333-3333-3333-3333-333333333333"},"schema":1,\
        "type":"event_delete","tzOffsetMin":540}
        """)
    }

    /// The API refuses a `trip_delete` with text or any key in `meta`, and
    /// reads the missing members as `null` and `{}`.
    func testGoldenTripDelete() throws {
        XCTAssertEqual(try json(type: .tripDelete, tripId: tripId), """
        {"createdAt":"1970-01-01T00:00:00.000Z","eventId":"11111111-1111-1111-1111-111111111111",\
        "schema":1,"tripId":"22222222-2222-2222-2222-222222222222","type":"trip_delete","tzOffsetMin":540}
        """)
    }

    // MARK: Golden snapshot — full envelope

    func testGoldenFullEnvelope() throws {
        let envelope = EnvelopeBuilder.envelope(
            eventId: eventId,
            type: .locationStream,
            createdAt: epoch,
            tzOffsetMin: -420,
            tripId: tripId,
            streamSessionId: sessionId,
            text: "hello",
            meta: ["device": .object(["model": .string("test")]), "latitude": .double(37.5)]
        )
        let json = String(decoding: try EnvelopeBuilder.encode(envelope), as: UTF8.self)
        XCTAssertEqual(json, """
        {"createdAt":"1970-01-01T00:00:00.000Z","eventId":"11111111-1111-1111-1111-111111111111",\
        "meta":{"device":{"model":"test"},"latitude":37.5},"schema":1,\
        "streamSessionId":"33333333-3333-3333-3333-333333333333","text":"hello",\
        "tripId":"22222222-2222-2222-2222-222222222222","type":"location_stream","tzOffsetMin":-420}
        """)
    }

    // MARK: Golden snapshot — minimal envelope (nil fields omitted)

    func testGoldenMinimalEnvelopeOmitsNilFields() throws {
        let envelope = EnvelopeBuilder.envelope(eventId: eventId,
                                                type: .note,
                                                createdAt: epoch,
                                                tzOffsetMin: nil)
        let json = String(decoding: try EnvelopeBuilder.encode(envelope), as: UTF8.self)
        XCTAssertEqual(json, """
        {"createdAt":"1970-01-01T00:00:00.000Z","eventId":"11111111-1111-1111-1111-111111111111",\
        "schema":1,"type":"note"}
        """)
    }

    // MARK: Attachments uploaded ahead of their event

    func testAnUploadedAttachmentIsNamedInTheEnvelope() throws {
        let envelope = EnvelopeBuilder.envelope(
            eventId: eventId, type: .video, createdAt: epoch, tzOffsetMin: nil,
            attachmentUploadKey: "uploads/11111111-1111-1111-1111-111111111111/attachment.mp4")
        let json = String(decoding: try EnvelopeBuilder.encode(envelope), as: UTF8.self)
        XCTAssertEqual(json, """
        {"attachment":{"uploadKey":"uploads/11111111-1111-1111-1111-111111111111/attachment.mp4"},\
        "createdAt":"1970-01-01T00:00:00.000Z","eventId":"11111111-1111-1111-1111-111111111111",\
        "schema":1,"type":"video"}
        """)
    }

    @MainActor
    func testAStoredEventCarriesItsUploadKey() throws {
        let fixture = try StoreFixture()
        let video = fixture.store.create(type: .video)
        XCTAssertNil(EnvelopeBuilder.envelope(for: video).attachment)

        video.attachmentUploadKey = "uploads/\(video.wireID)/attachment.mov"
        XCTAssertEqual(EnvelopeBuilder.envelope(for: video).attachment?.uploadKey,
                       "uploads/\(video.wireID)/attachment.mov")
        XCTAssertEqual(video.wireID, EnvelopeBuilder.envelope(for: video).eventId)
    }

    // MARK: Identifiers & offsets

    func testEventIdIsLowercased() {
        let envelope = EnvelopeBuilder.envelope(eventId: UUID(uuidString: "ABCDEF00-1234-5678-9ABC-DEF012345678")!,
                                                type: .note, createdAt: epoch, tzOffsetMin: nil)
        XCTAssertEqual(envelope.eventId, "abcdef00-1234-5678-9abc-def012345678")
    }

    func testTzOffsetMinutes() {
        let pdt = TimeZone(secondsFromGMT: -7 * 3600)!
        XCTAssertEqual(EnvelopeBuilder.tzOffsetMinutes(at: epoch, in: pdt), -420)
        let ist = TimeZone(secondsFromGMT: 5 * 3600 + 1800)!
        XCTAssertEqual(EnvelopeBuilder.tzOffsetMinutes(at: epoch, in: ist), 330)
    }

    // MARK: Batch encoding

    func testEncodeBatchIsAJSONArray() throws {
        let a = EnvelopeBuilder.envelope(eventId: eventId, type: .locationStream,
                                         createdAt: epoch, tzOffsetMin: -420)
        let b = EnvelopeBuilder.envelope(eventId: tripId, type: .locationStream,
                                         createdAt: epoch.addingTimeInterval(30), tzOffsetMin: -420)
        let data = try EnvelopeBuilder.encodeBatch([a, b])
        let decoded = try JSONDecoder().decode([EnvelopeV1].self, from: data)
        XCTAssertEqual(decoded, [a, b])
        XCTAssertEqual(data.first.map { Character(UnicodeScalar($0)) }, "[")
    }
}
