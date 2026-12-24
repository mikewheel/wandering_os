import SwiftData
import XCTest
@testable import BasicEventProducer

/// Events made from another source's records: a given id, kept on a second
/// create with that id, and no phone state for an event another device
/// recorded. Also what the store tells such an import about the phone's own
/// fixes and the trip's pauses.
@MainActor
final class EventStoreImportTests: XCTestCase {
    private var fixture: StoreFixture!
    private var store: EventStore { fixture.store }
    private let place: [String: JSONValue] = ["latitude": .double(35.6), "longitude": .double(135.7)]

    override func setUp() async throws {
        fixture = try StoreFixture()
    }

    override func tearDown() async throws {
        fixture = nil
    }

    func testCreateStoresTheGivenId() throws {
        let id = UUID()
        let event = store.create(id: id, type: .note, text: "Swim")
        XCTAssertEqual(event.id, id)
        XCTAssertEqual(try XCTUnwrap(store.event(withId: id)).text, "Swim")
    }

    func testASecondCreateWithTheSameIdReturnsTheStoredEventUnchanged() {
        let id = UUID()
        let first = store.create(id: id, type: .note, createdAt: Date(timeIntervalSince1970: 1_000), text: "Swim")
        first.status = .sent
        first.sentAt = Date(timeIntervalSince1970: 2_000)
        store.save()

        let second = store.create(id: id, type: .note, createdAt: Date(timeIntervalSince1970: 3_000), text: "Run")

        XCTAssertEqual(second.id, id)
        XCTAssertEqual(second.text, "Swim")
        XCTAssertEqual(second.createdAt, Date(timeIntervalSince1970: 1_000))
        XCTAssertEqual(second.status, .sent, "a sent event is not queued again")
        XCTAssertEqual(second.sentAt, Date(timeIntervalSince1970: 2_000))
        XCTAssertEqual(fixture.allEvents.count, 1)
    }

    func testEventsWithoutAGivenIdGetTheirOwn() {
        let first = store.create(type: .note, text: "One")
        let second = store.create(type: .note, text: "Two")
        XCTAssertNotEqual(first.id, second.id)
        XCTAssertEqual(fixture.allEvents.count, 2)
    }

    // MARK: Device context

    func testAnEventAnotherDeviceRecordedCarriesNoDeviceBlock() {
        XCTAssertTrue(fixture.settings.attachDeviceContext)
        let captured = store.create(type: .locationStream, metadata: ["latitude": .double(35.6)])
        let recorded = store.create(type: .locationStream, metadata: ["latitude": .double(35.6)],
                                    capturedHere: false)

        XCTAssertNotNil(captured.metadata["device"])
        XCTAssertEqual(recorded.metadata, ["latitude": .double(35.6)])
    }

    // MARK: Many events at once

    func testEventsCreatedUnderOneSaveAreFoundByIdBeforeIt() {
        let id = UUID()
        let events = store.savingOnce {
            [store.create(id: id, type: .locationStream), store.create(id: id, type: .locationStream)]
        }
        XCTAssertTrue(events[0] === events[1], "the second create finds the first")
        XCTAssertEqual(fixture.allEvents.count, 1)
        XCTAssertFalse(store.context.hasChanges, "saved at the end")
    }

    func testEventsCreatedUnderOneSaveAreWrittenOnce() {
        let saves = SaveCounter(of: store.context)
        store.savingOnce {
            for _ in 0..<3 { store.create(type: .locationStream) }
        }
        XCTAssertEqual(saves.count, 1)

        store.create(type: .locationStream)
        XCTAssertEqual(saves.count, 2, "a create on its own saves at once")
    }

    // MARK: Trip pauses

    func testMarkedPausesComeFromTheTripsOwnMarkers() {
        let trip = UUID()
        let start = Date(timeIntervalSince1970: 50_000)
        store.create(type: .tripPause, createdAt: start, trip: .fixed(trip))
        store.create(type: .tripResume, createdAt: start + 60, trip: .fixed(trip))
        store.create(type: .tripResume, createdAt: start + 30, trip: .fixed(UUID()))
        store.create(type: .note, createdAt: start + 90, text: "Tea", trip: .fixed(trip))
        store.create(type: .tripPause, createdAt: start + 120, trip: .fixed(trip))

        XCTAssertEqual(store.markedPauses(ofTrip: trip), [DateInterval(start: start, end: start + 60),
                                                          DateInterval(start: start + 120, end: .distantFuture)])
    }

    func testThePausesATripsMarkersRecordOutliveTheMarkers() throws {
        let trips = fixture.trips
        let start = Date(timeIntervalSince1970: 50_000)
        // Markers of pauses the trip records do not hold, as an older build left them.
        trips.startTrip(named: "Kyoto", publishWhileLive: true, at: start)
        let kyotoPause = store.create(type: .tripPause, createdAt: start + 100)
        store.create(type: .tripResume, createdAt: start + 200)
        trips.endTrip(at: start + 1_000)
        trips.startTrip(named: "Osaka", publishWhileLive: true, at: start + 2_000)
        let osakaMarkers = [store.create(type: .tripPause, createdAt: start + 2_100),
                            store.create(type: .tripResume, createdAt: start + 2_200)]
        // A pause this build recorded, with its markers.
        trips.pauseTrip(trackingWasOn: true, at: start + 2_300)
        trips.resumeTrip(at: start + 2_400)
        let recordedMarkers = [store.create(type: .tripPause, createdAt: start + 2_300),
                               store.create(type: .tripResume, createdAt: start + 2_400)]

        store.delete([kyotoPause])
        store.deleteEverywhere(osakaMarkers + recordedMarkers)

        let kyoto = [DateInterval(start: start + 100, end: start + 200)]
        let osaka = [DateInterval(start: start + 2_100, end: start + 2_200), DateInterval(start: start + 2_300, end: start + 2_400)]
        XCTAssertEqual(trips.pastTrips.first?.endedPauses, kyoto, "removed from the phone")
        XCTAssertEqual(trips.activeTrip?.endedPauses, osaka, "deleted everywhere, the recorded pause once")
        let relaunched = TripManager(defaults: fixture.defaults)
        XCTAssertEqual(relaunched.pastTrips.first?.endedPauses, kyoto)
        XCTAssertEqual(relaunched.activeTrip?.endedPauses, osaka)
    }

    // MARK: The phone's own fixes

    func testPhoneFixTimesLeaveOutFixesAnotherDeviceRecorded() {
        let start = Date(timeIntervalSince1970: 50_000)
        store.create(type: .locationStream, createdAt: start + 60)
        store.create(type: .locationStream, createdAt: start, metadata: ["latitude": .double(35.6)])
        store.create(type: .locationStream, createdAt: start + 30,
                     metadata: ["latitude": .double(35.6), "source": .string("apple_watch")], capturedHere: false)
        store.create(type: .note, createdAt: start + 70, text: "Lunch")
        store.create(type: .locationStream, createdAt: start + 90, metadata: ["profile": "source"])
        store.create(type: .locationStream, createdAt: start + 200)

        XCTAssertEqual(store.phoneFixTimes(from: start, to: start + 120), [start, start + 60, start + 90])
    }

    func testTheStretchesOfThePhonesTrackDeletedEverywhereAreKept() {
        let start = Date(timeIntervalSince1970: 50_000)
        let session = UUID()
        let fixes = (0..<4).map {
            store.create(type: .locationStream, createdAt: start + Double($0) * 30, metadata: place,
                         streamSessionId: session)
        }
        let loose = store.create(type: .locationStream, createdAt: start + 600, metadata: place)
        let pin = store.create(type: .location, createdAt: start + 700, metadata: place)
        var watchPlace = place
        watchPlace["source"] = .string("apple_watch")
        let watch = store.create(type: .locationStream, createdAt: start + 900, metadata: watchPlace,
                                 capturedHere: false)
        let note = store.create(type: .note, createdAt: start + 1_200, text: "Tea")

        store.deleteEverywhere(Array(fixes[1...2]) + [loose, pin, watch, note])

        let removed = [DateInterval(start: start + 30, end: start + 60), DateInterval(start: start + 600, duration: 0)]
        XCTAssertEqual(store.removedPhoneTrack(from: start, to: start + 2_000), removed,
                       "from the first to the last of fixes close together; none for a pin, the watch's fix or a note")
        XCTAssertEqual(store.removedPhoneTrack(from: start + 60, to: start + 600), removed, "both ends included")
        XCTAssertEqual(store.removedPhoneTrack(from: start + 61, to: start + 599), [])
        let relaunched = EventStore(context: store.context, settings: fixture.settings, trips: fixture.trips,
                                    defaults: fixture.defaults)
        XCTAssertEqual(relaunched.removedPhoneTrack(from: start, to: start + 2_000), removed)
    }

    func testARemovedRecordingSplitsWhereItsFixesAreMoreThanTwoMinutesApart() {
        let start = Date(timeIntervalSince1970: 50_000)
        let session = UUID()
        // The phone camped for an hour before the last fix, in the same recording.
        let offsets: [TimeInterval] = [0, 30, 150, 3_750]
        let fixes = offsets.map {
            store.create(type: .locationStream, createdAt: start + $0, metadata: place, streamSessionId: session)
        }

        store.delete(fixes)

        XCTAssertEqual(store.removedPhoneTrack(from: start, to: start + 4_000),
                       [DateInterval(start: start, end: start + 150), DateInterval(start: start + 3_750, duration: 0)],
                       "fixes two minutes apart share a stretch, so the overlap window around it is the one around its fixes")
    }

    func testTheStretchesOfThePhonesTrackRemovedFromThePhoneOnlyAreKept() {
        let start = Date(timeIntervalSince1970: 50_000)
        let unsent = store.create(type: .locationStream, createdAt: start, metadata: place)
        let sent = store.create(type: .locationStream, createdAt: start + 300, metadata: place)
        sent.status = .sent
        let cleared = store.create(type: .locationStream, createdAt: start + 600, metadata: place)
        cleared.status = .sent
        store.save()

        store.delete([unsent, sent])
        store.delete(cleared)

        XCTAssertTrue(fixture.allEvents.isEmpty)
        XCTAssertEqual(store.removedPhoneTrack(from: start, to: start + 600),
                       [start, start + 300, start + 600].map { DateInterval(start: $0, duration: 0) },
                       "deleted before it was sent, or left on the published page")
    }

    // MARK: Events deleted on the website

    /// They stay on the phone until the owner removes them there.
    func testAFixAndAPauseDeletedOnTheWebsiteCountBeforeAndAfterTheyLeaveThePhone() {
        let start = Date(timeIntervalSince1970: 50_000)
        let trip = fixture.trips.startTrip(named: "Kyoto", publishWhileLive: true, at: start)
        let deleted = [store.create(type: .locationStream, createdAt: start + 60, metadata: place),
                       store.create(type: .tripPause, createdAt: start + 600),
                       store.create(type: .tripResume, createdAt: start + 900)]
        for event in deleted {
            event.status = .sent
            store.serverAnswered(OwnerEvent(eventId: event.wireID, text: nil, createdAt: event.createdAt, place: .nowhere,
                                            deleted: true), about: event)
        }
        let pause = DateInterval(start: start + 600, end: start + 900)
        XCTAssertEqual(store.phoneFixTimes(from: start, to: start + 120), [start + 60])
        XCTAssertEqual(store.markedPauses(ofTrip: trip.id), [pause])

        store.delete(deleted)

        XCTAssertTrue(fixture.allEvents.isEmpty)
        XCTAssertEqual(store.removedPhoneTrack(from: start, to: start + 120), [DateInterval(start: start + 60, duration: 0)])
        XCTAssertEqual(fixture.trips.activeTrip?.endedPauses, [pause])
    }
}

/// Counts the saves of one model context.
private final class SaveCounter {
    private(set) var count = 0
    private var observer: NSObjectProtocol?

    init(of context: ModelContext) {
        observer = NotificationCenter.default.addObserver(forName: ModelContext.didSave, object: context,
                                                          queue: nil) { [unowned self] _ in self.count += 1 }
    }

    deinit {
        if let observer { NotificationCenter.default.removeObserver(observer) }
    }
}
