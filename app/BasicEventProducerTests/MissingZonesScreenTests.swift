import CoreLocation
import SwiftUI
import XCTest
@testable import BasicEventProducer

/// Screens of a phone that cannot read the privacy zones it stored.
@MainActor
final class MissingZonesScreenTests: XCTestCase {
    private var host: ScreenHost!

    override func setUp() async throws {
        host = try ScreenHost(storedZones: Data("[{}]".utf8))
    }

    override func tearDown() async throws {
        host.close()
    }

    func testTheOwnerConfirmsTheListOnThePrivacyZonesScreen() async throws {
        host.fixture.settings.produceURLString = ""   // no sync will bring the zones back
        try await host.show(NavigationStack { PrivacyZonesView() })
        XCTAssertEqual(host.rowCounts.first, 2, "what is missing, and the button")

        try await host.press(row: IndexPath(item: 1, section: 0))
        XCTAssertTrue(host.zones.areKnown)
        await host.settle(10) { host.rowCounts.first == 1 }
        XCTAssertEqual(host.rowCounts.first, 1, "the map comes first again")
    }

    func testThereIsNothingToConfirmBeforeTheSync() async throws {
        try await host.show(NavigationStack { PrivacyZonesView() })
        XCTAssertEqual(host.zones.gap, .unread)
        XCTAssertEqual(host.rowCounts.first, 1, "no button")
    }

    /// Writes a note with "Include Location" on.
    private func sendNote(_ text: String) async throws -> Event? {
        try await host.show(NavigationStack { NoteComposerView() })
        try await host.type(text)
        try await host.pressBarButton("Send")
        var note: Event? { host.fixture.allEvents.first { $0.text == text } }
        await host.settle(10) { note != nil }
        return note
    }

    func testANoteIsSavedWithoutAPlaceUntilTheListIsComplete() async throws {
        host.fixture.settings.produceURLString = ""
        host.location.latest = CLLocation(latitude: 35, longitude: 135)
        let before = try await sendNote("Before")
        XCTAssertEqual(before?.place, .nowhere)

        host.zones.confirmList()
        let after = try await sendNote("After")
        XCTAssertEqual(after?.place, .at(latitude: 35, longitude: 135))
    }

    func testATripMarkerIsSavedWithoutAPlaceUntilTheListIsComplete() async throws {
        host.fixture.settings.produceURLString = ""
        host.fixture.trips.startTrip(named: "Kyoto", publishWhileLive: true)
        host.location.latest = CLLocation(latitude: 35, longitude: 135)
        let pauseOrResume = IndexPath(item: 1, section: 0)
        try await host.show(NavigationStack { List { TripStatusSection() } })
        try await host.press(row: pauseOrResume)
        await host.settle(10) { host.fixture.trips.isPaused }
        await host.settle { false }

        host.zones.confirmList()
        try await host.press(row: pauseOrResume)
        var resume: Event? { host.fixture.allEvents.first { $0.type == .tripResume } }
        await host.settle(10) { resume?.place != .nowhere }
        XCTAssertEqual(host.fixture.allEvents.first { $0.type == .tripPause }?.place, .nowhere)
        XCTAssertEqual(resume?.place, .at(latitude: 35, longitude: 135))
    }

    func testTheLocationScreenTakesNoPositionUntilTheListIsComplete() async throws {
        host.fixture.settings.produceURLString = ""
        let capture = IndexPath(item: 0, section: 0)
        try await host.show(NavigationStack { LocationCaptureView() })
        try await host.press(row: capture)
        await host.settle { host.location.hasPendingOneShot }
        XCTAssertFalse(host.location.hasPendingOneShot)

        host.zones.confirmList()
        await host.settle { false }
        try await host.press(row: capture)
        await host.settle(10) { host.location.hasPendingOneShot }
        host.location.locationManager(CLLocationManager(),
                                      didUpdateLocations: [CLLocation(latitude: 35, longitude: 135)])
        await host.settle(10) { !host.fixture.allEvents.isEmpty }
        XCTAssertEqual(host.fixture.allEvents.map(\.place), [.at(latitude: 35, longitude: 135)])
    }
}
