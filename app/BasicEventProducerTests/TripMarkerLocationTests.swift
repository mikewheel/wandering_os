import CoreLocation
import XCTest
@testable import BasicEventProducer

/// Pause, resume and end markers carry the phone's place when a fix is already
/// in hand, under the same privacy rule as notes.
@MainActor
final class TripMarkerLocationTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 100_000)
    private let markers: [EventType] = [.tripPause, .tripResume, .tripEnd]
    private var store: EventStore!
    private var fixture: StoreFixture!

    override func setUp() async throws {
        fixture = try StoreFixture()
        store = fixture.store
    }

    private func fix(age: TimeInterval) -> CLLocation {
        CLLocation(coordinate: CLLocationCoordinate2D(latitude: 35.6586, longitude: 139.7454),
                   altitude: 40, horizontalAccuracy: 6, verticalAccuracy: 3,
                   timestamp: now.addingTimeInterval(-age))
    }

    private func marker(_ type: EventType, fix: CLLocation?, zones: [PrivacyZone] = []) -> Event {
        store.createTripMarker(type, latestFix: fix, filter: ZoneFilter(zones: zones), now: now)
    }

    func testMarkersOutsideAZoneCarryTheFix() {
        for type in markers {
            let event = marker(type, fix: fix(age: 10))
            XCTAssertEqual(event.type, type)
            XCTAssertEqual(event.latitude, 35.6586)
            XCTAssertEqual(event.longitude, 139.7454)
            XCTAssertEqual(event.horizontalAccuracy, 6)
        }
    }

    func testMarkersInsideAZoneCarryNoCoordinates() {
        let hotel = PrivacyZone(name: "Hotel", lat: 35.6586, lon: 139.7454, kind: .lodging)
        for type in markers {
            let event = marker(type, fix: fix(age: 10), zones: [hotel])
            XCTAssertEqual(event.type, type, "the marker itself still goes out")
            XCTAssertNil(event.coordinate)
            XCTAssertNil(event.metadata["altitude"])
        }
    }

    func testAMissingOrOldFixIsLeftOut() {
        XCTAssertNil(marker(.tripEnd, fix: nil).coordinate)
        XCTAssertNotNil(marker(.tripEnd, fix: fix(age: CaptureLocationPolicy.maxFixAge)).coordinate)
        XCTAssertNil(marker(.tripEnd, fix: fix(age: CaptureLocationPolicy.maxFixAge + 1)).coordinate)
    }
}
