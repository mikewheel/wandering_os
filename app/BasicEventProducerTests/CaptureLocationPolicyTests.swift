import XCTest
@testable import BasicEventProducer

/// PRD §4 "Include Location" captures: where the fix comes from (reuse a
/// recent stream fix — no radio wake, §4.9 battery budget), whether it may be
/// attached at all (§4.6 layer (a) extended to content geotags: in a drop zone
/// the event still sends, the position doesn't), and how location metadata
/// merges into the form's own keys.
final class CaptureLocationPolicyTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_000_000)

    // MARK: Source selection (reuse a recent fix instead of waking the radio)

    func testNoKnownFixRequiresOneShot() {
        XCTAssertEqual(CaptureLocationPolicy.source(latestFixTimestamp: nil, now: now), .oneShot)
    }

    func testFreshFixIsReused() {
        XCTAssertEqual(CaptureLocationPolicy.source(latestFixTimestamp: now.addingTimeInterval(-30), now: now),
                       .reuse)
    }

    func testFixExactlyAtMaxAgeIsReused() {
        let atBoundary = now.addingTimeInterval(-CaptureLocationPolicy.maxFixAge)
        XCTAssertEqual(CaptureLocationPolicy.source(latestFixTimestamp: atBoundary, now: now), .reuse)
    }

    func testStaleFixRequiresOneShot() {
        XCTAssertEqual(CaptureLocationPolicy.source(latestFixTimestamp: now.addingTimeInterval(-61), now: now),
                       .oneShot)
    }

    func testFutureTimestampCountsAsFresh() {
        // Clock skew: a fix "from the future" is at worst brand new.
        XCTAssertEqual(CaptureLocationPolicy.source(latestFixTimestamp: now.addingTimeInterval(5), now: now),
                       .reuse)
    }

    // MARK: A position that tracking holds (trip markers)

    func testAnOldFixIsReusedWhileTrackingHoldsThePosition() {
        let anHourAgo = now.addingTimeInterval(-3_600)
        XCTAssertEqual(CaptureLocationPolicy.source(latestFixTimestamp: anHourAgo, positionHeld: true, now: now),
                       .reuse)
        XCTAssertEqual(CaptureLocationPolicy.source(latestFixTimestamp: anHourAgo, positionHeld: false, now: now),
                       .oneShot)
    }

    func testAHeldPositionWithoutAFixStillNeedsAOneShot() {
        XCTAssertEqual(CaptureLocationPolicy.source(latestFixTimestamp: nil, positionHeld: true, now: now),
                       .oneShot)
    }

    // MARK: Fixes requested for a trip marker

    func testAVagueOrInvalidFixIsNotGoodEnoughForAMarker() {
        XCTAssertTrue(CaptureLocationPolicy.isAccurateEnoughForMarker(horizontalAccuracy: 8))
        XCTAssertTrue(CaptureLocationPolicy.isAccurateEnoughForMarker(
            horizontalAccuracy: CaptureLocationPolicy.maxMarkerAccuracyMeters))
        XCTAssertFalse(CaptureLocationPolicy.isAccurateEnoughForMarker(horizontalAccuracy: 1_414),
                       "a cell-tower fix")
        XCTAssertFalse(CaptureLocationPolicy.isAccurateEnoughForMarker(horizontalAccuracy: -1),
                       "CoreLocation marks an invalid fix with a negative accuracy")
    }

    func testAMarkerReusesOnlyAFixAccurateEnough() {
        let recent = now.addingTimeInterval(-10)
        let anHourAgo = now.addingTimeInterval(-3_600)
        XCTAssertEqual(CaptureLocationPolicy.markerSource(latestFixTimestamp: recent, horizontalAccuracy: 8,
                                                          positionHeld: false, now: now), .reuse)
        XCTAssertEqual(CaptureLocationPolicy.markerSource(latestFixTimestamp: anHourAgo, horizontalAccuracy: 8,
                                                          positionHeld: true, now: now), .reuse)
        XCTAssertEqual(CaptureLocationPolicy.markerSource(latestFixTimestamp: recent, horizontalAccuracy: 1_414,
                                                          positionHeld: false, now: now), .oneShot,
                       "a recent cell-tower fix")
        XCTAssertEqual(CaptureLocationPolicy.markerSource(latestFixTimestamp: anHourAgo, horizontalAccuracy: 1_414,
                                                          positionHeld: true, now: now), .oneShot,
                       "a held cell-tower fix")
        XCTAssertEqual(CaptureLocationPolicy.markerSource(latestFixTimestamp: anHourAgo, horizontalAccuracy: 8,
                                                          positionHeld: false, now: now), .oneShot)
    }

    // MARK: Privacy (drop zones omit the coords; the event still sends)

    private let dropZone = PrivacyZone(name: "West End flat",
                                       lat: 49.2900, lon: -123.1330,
                                       radiusM: 400, kind: .home)

    func testInsideDropZoneMayNotAttach() {
        XCTAssertFalse(CaptureLocationPolicy.mayAttach(lat: 49.2910, lon: -123.1330,
                                                       filter: ZoneFilter(zones: [dropZone])))
    }

    func testOutsideZoneMayAttach() {
        XCTAssertTrue(CaptureLocationPolicy.mayAttach(lat: 49.2950, lon: -123.1330,
                                                      filter: ZoneFilter(zones: [dropZone])))
    }

    func testInsideMaskZoneMayAttach() {
        // A mask zone the server has confirmed doesn't drop client-side —
        // coords upload so the server can relocate them to the decoy (mirrors
        // ZoneFilter/zoneVerdict semantics). Until then the coords are left off.
        let masked = PrivacyZone(name: "Hotel", lat: 49.2900, lon: -123.1330,
                                 radiusM: 400, kind: .lodging,
                                 maskTo: .init(lat: 49.2800, lon: -123.1200, name: "North Station"))
        XCTAssertTrue(CaptureLocationPolicy.mayAttach(lat: 49.2905, lon: -123.1330,
                                                      filter: ZoneFilter(zones: [masked], unconfirmed: [])))
        XCTAssertFalse(CaptureLocationPolicy.mayAttach(lat: 49.2905, lon: -123.1330,
                                                       filter: ZoneFilter(zones: [masked], unconfirmed: [masked.id])))
    }

    func testNoZonesMayAttach() {
        XCTAssertTrue(CaptureLocationPolicy.mayAttach(lat: 49.29, lon: -123.13,
                                                      filter: ZoneFilter(zones: [])))
    }

    // MARK: Merge (never clobber the form's own keys)

    func testLocationKeysMergeIntoFormMetadata() {
        let merged = CaptureLocationPolicy.merged(
            formMetadata: ["characterCount": .int(12), "paragraphCount": .int(1)],
            locationMetadata: ["latitude": .double(49.29), "longitude": .double(-123.13)])
        XCTAssertEqual(merged["characterCount"], .int(12))
        XCTAssertEqual(merged["paragraphCount"], .int(1))
        XCTAssertEqual(merged["latitude"], .double(49.29))
        XCTAssertEqual(merged["longitude"], .double(-123.13))
    }

    func testFormKeysWinOnCollision() {
        let merged = CaptureLocationPolicy.merged(
            formMetadata: ["timestamp": .string("form-owns-this")],
            locationMetadata: ["timestamp": .string("2026-07-06T12:00:00Z"),
                               "latitude": .double(1)])
        XCTAssertEqual(merged["timestamp"], .string("form-owns-this"))
        XCTAssertEqual(merged["latitude"], .double(1))
    }

    func testEmptyLocationMetadataLeavesFormUntouched() {
        let form: [String: JSONValue] = ["durationSeconds": .double(3.5)]
        XCTAssertEqual(CaptureLocationPolicy.merged(formMetadata: form, locationMetadata: [:]), form)
    }
}
