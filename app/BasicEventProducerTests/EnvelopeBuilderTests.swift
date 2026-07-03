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
