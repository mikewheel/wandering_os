import XCTest
@testable import BasicEventProducer

/// A new time for an event: the clock it is shown in, the times the API
/// accepts, and the seconds a minute-level pick keeps.
final class EventTimeEditTests: XCTestCase {
    private let start = Date(timeIntervalSince1970: 1_782_000_000)

    private func trip(endedAt: Date? = nil) -> TripRecord {
        TripRecord(id: UUID(), name: "Kyoto", startedAt: start, endedAt: endedAt, publishWhileLive: true)
    }

    // MARK: Time zone

    func testTheZoneIsTheOneTheEventWasCapturedIn() {
        XCTAssertEqual(EventTimeEdit.zone(offsetMin: -420).secondsFromGMT(), -25_200)
        XCTAssertEqual(EventTimeEdit.zone(offsetMin: 330).secondsFromGMT(), 19_800)
        XCTAssertEqual(EventTimeEdit.zone(offsetMin: nil), TimeZone.current, "an event stored without one")
    }

    func testZoneLabels() {
        XCTAssertEqual(EventTimeEdit.zoneLabel(offsetMin: -420), "GMT\u{2212}7")
        XCTAssertEqual(EventTimeEdit.zoneLabel(offsetMin: 330), "GMT+5:30")
        XCTAssertEqual(EventTimeEdit.zoneLabel(offsetMin: -570), "GMT\u{2212}9:30")
        XCTAssertEqual(EventTimeEdit.zoneLabel(offsetMin: 0), "GMT")
    }

    func testTheZoneIsNamedWhenThePhoneShowsAnotherClock() throws {
        let elsewhere = try XCTUnwrap(TimeZone(secondsFromGMT: 3_600))
        XCTAssertEqual(EventTimeEdit.zoneNote(offsetMin: -420, at: start, phone: elsewhere),
                       "Shown in the time zone where this was captured (GMT\u{2212}7).")
        let sameClock = try XCTUnwrap(TimeZone(secondsFromGMT: -25_200))
        XCTAssertNil(EventTimeEdit.zoneNote(offsetMin: -420, at: start, phone: sameClock))
        XCTAssertNil(EventTimeEdit.zoneNote(offsetMin: nil, at: start, phone: elsewhere), "shown in the phone's zone")
    }

    // MARK: Range

    func testAPastTripRunsFromItsStartToItsEnd() {
        let range = EventTimeEdit.allowedRange(trip: trip(endedAt: start + 7_200), now: start + 86_400)
        XCTAssertFalse(range.contains(start - 1))
        XCTAssertTrue(range.contains(start + 3_600))
        XCTAssertFalse(range.contains(start + 7_201))
    }

    /// The trip's `trip_start`, whose time the API compares with, is saved a
    /// moment after the trip itself starts on the phone.
    func testTheRangeLeavesTheFirstSecondOfATripOut() {
        let range = EventTimeEdit.allowedRange(trip: trip(endedAt: start + 7_200), now: start + 86_400)
        XCTAssertEqual(range.lowerBound, start + 1)
    }

    /// A trip ended by an older build has a `trip_end`, whose time the API
    /// compares with, saved a moment before the trip's end on the phone.
    func testTheRangeLeavesTheLastSecondOfATripOut() {
        let range = EventTimeEdit.allowedRange(trip: trip(endedAt: start + 7_200), now: start + 86_400)
        XCTAssertEqual(range.upperBound, start + 7_199)
    }

    func testTheActiveTripRunsToNow() {
        let range = EventTimeEdit.allowedRange(trip: trip(), now: start + 3_600)
        XCTAssertEqual(range.lowerBound, start + 1)
        XCTAssertEqual(range.upperBound, start + 3_600)
    }

    func testOutsideATripAnyPastTimeIsAllowed() {
        let now = start + 3_600
        let range = EventTimeEdit.allowedRange(trip: nil, now: now)
        XCTAssertTrue(range.contains(Date(timeIntervalSince1970: 0)))
        XCTAssertEqual(range.upperBound, now)
    }

    func testAClockThatSteppedBackLeavesARangeOfOneInstant() {
        let range = EventTimeEdit.allowedRange(trip: trip(), now: start - 60)
        XCTAssertEqual(range.lowerBound, range.upperBound)
    }

    // MARK: Picked time

    func testAMinuteLevelPickKeepsTheOriginalSeconds() {
        let original = Date(timeIntervalSince1970: 1_782_003_821.469)   // 01:03:41.469 UTC
        let range = EventTimeEdit.allowedRange(trip: nil, now: original + 86_400)
        let picked = Date(timeIntervalSince1970: 1_782_007_200)         // 02:00:00 UTC
        XCTAssertEqual(EventTimeEdit.resolved(picked: picked, original: original, in: range).timeIntervalSince1970,
                       1_782_007_241.469, accuracy: 0.000_1)
        let pickedWithSeconds = picked + 27                              // a picker that kept its own seconds
        XCTAssertEqual(EventTimeEdit.resolved(picked: pickedWithSeconds, original: original, in: range),
                       EventTimeEdit.resolved(picked: picked, original: original, in: range))
    }

    func testAPickInTheOriginalMinuteIsTheOriginalTime() {
        let original = start + 3_641.5
        let range = EventTimeEdit.allowedRange(trip: trip(endedAt: start + 7_200), now: start + 86_400)
        XCTAssertEqual(EventTimeEdit.resolved(picked: original, original: original, in: range), original)
        XCTAssertEqual(EventTimeEdit.resolved(picked: start + 3_600, original: original, in: range), original)
        let outside = EventTimeEdit.allowedRange(trip: nil, now: start)
        XCTAssertEqual(EventTimeEdit.resolved(picked: original, original: original, in: outside), original,
                       "an unchanged time stays as it is, wherever it lies")
    }

    func testAPickInTheFirstOrLastMinuteStaysInsideTheTrip() {
        let range = EventTimeEdit.allowedRange(trip: trip(endedAt: start + 7_230), now: start + 86_400)
        let original = start + 3_659   // its seconds fall after the end's in the last minute
        XCTAssertEqual(EventTimeEdit.resolved(picked: start + 7_200, original: original, in: range), start + 7_229)
        let early = start + 3_600.5    // and before the start's in the first minute
        XCTAssertEqual(EventTimeEdit.resolved(picked: start, original: early, in: range), start + 1)
    }
}
