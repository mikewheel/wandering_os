import XCTest
@testable import BasicEventProducer

/// JULY4 report S1: the store used to decode the zone list all-or-nothing —
/// one zone the app didn't understand nil'd the WHOLE list, pull() silently
/// kept the stale copy (lastSyncError stayed nil), and the next push()
/// clobbered the server. These pin the tolerant decode + version handling.
final class PrivacyZoneStoreTests: XCTestCase {
    private let goodZone = """
    {"id": "0197f4a1-9999-4000-8000-000000000001", "name": "West End",
     "center": {"lat": 42.3651, "lon": -71.0645}, "radiusM": 800, "kind": "home"}
    """
    private let secondZone = """
    {"id": "ABCD1234-0000-4000-8000-000000000002", "name": "Hotel",
     "center": {"lat": 37.77, "lon": -122.41}, "radiusM": 400, "kind": "lodging"}
    """

    func testWrappedListWithVersionParses() throws {
        let data = Data("{\"zones\": [\(goodZone), \(secondZone)], \"version\": 7}".utf8)
        let parsed = try XCTUnwrap(PrivacyZoneStore.parseZoneList(data))
        XCTAssertEqual(parsed.zones.count, 2)
        XCTAssertEqual(parsed.version, 7)
        XCTAssertEqual(parsed.skipped, 0)
    }

    func testBareArrayStillParses() throws {
        // pre-version servers replied with a bare array
        let data = Data("[\(goodZone)]".utf8)
        let parsed = try XCTUnwrap(PrivacyZoneStore.parseZoneList(data))
        XCTAssertEqual(parsed.zones.count, 1)
        XCTAssertNil(parsed.version)
    }

    func testUnparsableZoneIsSkippedNotFatal() throws {
        // a zone with an unknown kind must not nil the whole list (S1)
        let alien = """
        {"id": "z-camp", "name": "Camp", "center": {"lat": 1, "lon": 2},
         "radiusM": 400, "kind": "campsite"}
        """
        let data = Data("{\"zones\": [\(goodZone), \(alien), \(secondZone)], \"version\": 3}".utf8)
        let parsed = try XCTUnwrap(PrivacyZoneStore.parseZoneList(data))
        XCTAssertEqual(parsed.zones.map(\.name), ["West End", "Hotel"])
        XCTAssertEqual(parsed.skipped, 1)
        XCTAssertEqual(parsed.version, 3)
    }

    func testGarbageIsNil() {
        XCTAssertNil(PrivacyZoneStore.parseZoneList(Data("not json".utf8)))
        XCTAssertNil(PrivacyZoneStore.parseZoneList(Data("{\"other\": 1}".utf8)))
    }

    func testEmptyListParsesAsEmpty() throws {
        let parsed = try XCTUnwrap(PrivacyZoneStore.parseZoneList(Data("{\"zones\": [], \"version\": 0}".utf8)))
        XCTAssertEqual(parsed.zones, [])
        XCTAssertEqual(parsed.skipped, 0)
    }

    func testPushBodyWrapsZonesForTheServerContract() throws {
        // zoneListSchema is `{zones: [...]}` — a bare array 400s. The store
        // used to encode the bare array; this pins the wrapped shape.
        let zone = try JSONDecoder().decode(PrivacyZone.self, from: Data(goodZone.utf8))
        let body = try XCTUnwrap(PrivacyZoneStore.pushBody(for: [zone]))
        let decoded = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: body) as? [String: Any])
        let zones = try XCTUnwrap(decoded["zones"] as? [[String: Any]])
        XCTAssertEqual(zones.count, 1)
        XCTAssertEqual(zones[0]["id"] as? String, "0197f4a1-9999-4000-8000-000000000001")
    }
}
