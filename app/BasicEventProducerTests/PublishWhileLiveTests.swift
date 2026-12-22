import XCTest
@testable import BasicEventProducer

/// The "Publish while live" switch (PRD §9.3). It is read when a trip starts.
/// Off, the trip's `trip_start` carries `meta.publishWhileLive: false`, and the
/// server holds the trip's page until the trip ends.
@MainActor
final class PublishWhileLiveTests: XCTestCase {
    private var suiteName: String!
    private var defaults: UserDefaults!

    override func setUp() async throws {
        suiteName = "PublishWhileLiveTests-\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suiteName)
    }

    override func tearDown() async throws {
        defaults.removePersistentDomain(forName: suiteName)
    }

    // MARK: The setting

    func testTheSwitchIsOnByDefault() {
        XCTAssertTrue(AppSettings(defaults: defaults).publishWhileLive)
    }

    func testTheSwitchPersists() {
        AppSettings(defaults: defaults).publishWhileLive = false
        XCTAssertFalse(AppSettings(defaults: defaults).publishWhileLive)
        XCTAssertEqual(defaults.object(forKey: "settings.publishWhileLive") as? Bool, false)

        AppSettings(defaults: defaults).publishWhileLive = true
        XCTAssertTrue(AppSettings(defaults: defaults).publishWhileLive)
    }

    // MARK: The trip

    func testATripKeepsTheSwitchAsItStoodAtItsStart() {
        let trips = TripManager(defaults: defaults)
        let trip = trips.startTrip(named: "Kyoto", publishWhileLive: false)
        XCTAssertEqual(trip.publishWhileLive, false)
        XCTAssertTrue(trip.isHeld)

        let relaunched = TripManager(defaults: defaults)
        XCTAssertEqual(relaunched.activeTrip?.publishWhileLive, false)
        XCTAssertEqual(relaunched.activeTrip?.isHeld, true)

        let ended = relaunched.endTrip()
        XCTAssertEqual(ended?.publishWhileLive, false)
        XCTAssertEqual(ended?.isHeld, false, "the server publishes the page when the trip ends")
    }

    func testATripStartedWithTheSwitchOnIsNotHeld() {
        let trip = TripManager(defaults: defaults).startTrip(named: "Osaka", publishWhileLive: true)
        XCTAssertEqual(trip.publishWhileLive, true)
        XCTAssertFalse(trip.isHeld)
    }

    func testTripsStoredBeforeTheSwitchExistedDecodeAndPublishLive() {
        let id = "33333333-3333-3333-3333-333333333333"
        defaults.set(Data(#"{"id":"\#(id)","name":"Old trip","startedAt":1000}"#.utf8),
                     forKey: "trips.active")
        defaults.set(Data(#"[{"id":"\#(id)","name":"Older trip","startedAt":10,"endedAt":20}]"#.utf8),
                     forKey: "trips.past")

        let trips = TripManager(defaults: defaults)
        XCTAssertEqual(trips.activeTrip?.name, "Old trip")
        XCTAssertNil(trips.activeTrip?.publishWhileLive)
        XCTAssertEqual(trips.activeTrip?.isHeld, false)
        XCTAssertEqual(trips.pastTrips.map(\.name), ["Older trip"])
    }

    // MARK: The trip_start event

    func testTripStartCarriesTheKeyOnlyWhenTheSwitchIsOff() {
        let trips = TripManager(defaults: defaults)
        let held = trips.startTrip(named: "Kyoto", publishWhileLive: false)
        XCTAssertEqual(StartTripSheet.metadata(for: held), ["name": "Kyoto", "publishWhileLive": false])

        let live = trips.startTrip(named: "Osaka", publishWhileLive: true)
        XCTAssertEqual(StartTripSheet.metadata(for: live), ["name": "Osaka"], "an absent key means publish")
    }

    /// The server holds the page when `meta.publishWhileLive` is the JSON value `false`.
    func testTheFlagGoesOutAsAJSONBoolean() throws {
        let fixture = try StoreFixture()
        fixture.settings.attachDeviceContext = false
        let trip = fixture.trips.startTrip(named: "Kyoto", publishWhileLive: false)
        let event = fixture.store.create(type: .tripStart, text: trip.name,
                                         metadata: StartTripSheet.metadata(for: trip))

        let json = try EnvelopeBuilder.encode(EnvelopeBuilder.envelope(for: event))
        let envelope = try XCTUnwrap(JSONSerialization.jsonObject(with: json) as? [String: Any])
        XCTAssertEqual(envelope["type"] as? String, "trip_start")
        XCTAssertEqual(envelope["tripId"] as? String, trip.id.uuidString.lowercased())
        let wire = String(decoding: json, as: UTF8.self)
        XCTAssertTrue(wire.contains(#""meta":{"name":"Kyoto","publishWhileLive":false}"#), wire)
    }

    // MARK: The Blog tab

    private let blog = URL(string: "https://blog.example.com")!

    func testTheBlogTabOpensTheHomePageForAHeldTrip() {
        let trip = TripManager(defaults: defaults).startTrip(named: "Kyoto", publishWhileLive: false)
        XCTAssertEqual(BlogURL.target(base: blog, activeTrip: trip, token: "secret")?.absoluteString,
                       "https://blog.example.com/?token=secret")
    }

    func testTheBlogTabOpensTheTripPageForATripThatPublishesLive() {
        let live = TripManager(defaults: defaults).startTrip(named: "Osaka", publishWhileLive: true)
        let stored = TripRecord(id: UUID(), name: "Old trip", startedAt: Date(timeIntervalSince1970: 1_000),
                                publishWhileLive: nil)
        for trip in [live, stored] {
            XCTAssertEqual(BlogURL.target(base: blog, activeTrip: trip, token: "secret")?.absoluteString,
                           "https://blog.example.com/?trip=trips/\(trip.id.uuidString.lowercased())&token=secret")
        }
    }

    func testTheBlogTabOpensTheHomePageWithNoTrip() {
        XCTAssertEqual(BlogURL.target(base: blog, activeTrip: nil, token: "")?.absoluteString,
                       "https://blog.example.com/")
    }

    func testTheBadgeSaysHeldWhileTheServerHoldsThePage() {
        XCTAssertEqual(LiveBadge(isPaused: false, isHeld: false).text, "● LIVE")
        XCTAssertEqual(LiveBadge(isPaused: true, isHeld: false).text, "PAUSED")
        XCTAssertEqual(LiveBadge(isPaused: false, isHeld: true).text, "HELD")
        XCTAssertEqual(LiveBadge(isPaused: true, isHeld: true).text, "HELD",
                       "the badge says why the tab shows the home page")
    }
}
