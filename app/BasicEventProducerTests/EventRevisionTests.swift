import XCTest
@testable import BasicEventProducer

/// Editing and deleting events: what changes on the phone, and what is queued
/// for the server.
@MainActor
final class EventRevisionTests: XCTestCase {
    private var fixture: StoreFixture!
    private var store: EventStore { fixture.store }

    override func setUp() async throws {
        fixture = try StoreFixture()
    }

    override func tearDown() async throws {
        fixture = nil
    }

    private func envelope(_ event: Event?) throws -> EnvelopeV1 {
        EnvelopeBuilder.envelope(for: try XCTUnwrap(event))
    }

    /// The JSON object the server receives for an event.
    private func wireJSON(_ envelope: EnvelopeV1) throws -> [String: Any] {
        try XCTUnwrap(JSONSerialization.jsonObject(with: EnvelopeBuilder.encode(envelope)) as? [String: Any])
    }

    /// An event the server has, captured at `createdAt` in the active trip.
    private func sentEvent(_ type: EventType, at createdAt: Date = Date(), text: String? = nil,
                           metadata: [String: JSONValue]? = nil, tzOffsetMin: Int? = nil) -> Event {
        let event = store.create(type: type, createdAt: createdAt, text: text, metadata: metadata,
                                 tzOffsetMin: tzOffsetMin)
        event.status = .sent
        event.lastAttemptAt = Date()
        store.save()
        return event
    }

    private let tripStart = Date(timeIntervalSince1970: 1_782_000_000)
    private let kyoto = EventChanges.Place.at(latitude: 35.011636, longitude: 135.768029)
    /// A fix as `LocationService` records it, with a note's own key beside it.
    private let capturedFix: [String: JSONValue] = [
        "latitude": 35.003921, "longitude": 135.778442, "horizontalAccuracy": 8.5, "altitude": 41.2,
        "verticalAccuracy": 3.5, "timestamp": "2026-06-21T00:10:00.000Z", "speed": 1.25, "course": 90.5,
        "characterCount": 5,
    ]
    private let noZones = ZoneFilter(zones: [])
    /// About 400 m around a flat, and around a hotel with a decoy at a station.
    private let home = PrivacyZone(id: "home", name: "Flat", lat: 49.29, lon: -123.133, radiusM: 400, kind: .home)
    private let hotel = PrivacyZone(id: "hotel", name: "Hotel", lat: 35.0116, lon: 135.7681, radiusM: 400,
                                    kind: .lodging, maskTo: .init(lat: 35.0135, lon: 135.7707, name: "Station"))

    // MARK: Types (mirrors canEditText, canDelete, canMove and canClearPlace in services/shared/src/revisions.ts)

    func testEditableTypes() {
        let editable: Set<EventType> = [.note, .location, .photo, .video, .audio, .workout, .tripStart, .tripSummary]
        XCTAssertEqual(Set(EventType.allCases.filter(\.canEditText)), editable)
    }

    func testDeletableTypes() {
        let fixed: Set<EventType> = [.tripStart, .tripEnd, .eventEdit, .eventDelete, .tripDelete]
        XCTAssertEqual(Set(EventType.allCases.filter { !$0.canDelete }), fixed)
    }

    /// Every type, as `canMove` and `canClearPlace` decide on the server.
    func testWhichTypesMoveAndWhichCanLoseTheirPlace() {
        let rules: [EventType: (move: Bool, clearPlace: Bool)] = [
            .note: (true, true),
            .location: (true, false),
            .photo: (true, true),
            .video: (true, true),
            .audio: (true, true),
            .workout: (true, true),
            .locationStream: (false, false),
            .bluetooth: (false, false),
            .sensorSnapshot: (false, false),
            .llm: (false, false),
            .tripStart: (false, false),
            .tripEnd: (false, false),
            .tripSummary: (false, false),
            .tripPause: (false, false),
            .tripResume: (false, false),
            .eventEdit: (false, false),
            .eventDelete: (false, false),
            .tripDelete: (false, false),
        ]
        XCTAssertEqual(Set(rules.keys), Set(EventType.allCases), "a new type needs its rules here")
        for (type, rule) in rules {
            XCTAssertEqual(type.canMove, rule.move, "\(type) canMove")
            XCTAssertEqual(type.canClearPlace, rule.clearPlace, "\(type) canClearPlace")
        }
    }

    // MARK: Editing

    func testEditingAnEventNeverAttemptedStaysLocal() {
        let note = store.create(type: .note, text: "Frist",
                                metadata: NoteMetrics.metadata(for: "Frist"))
        XCTAssertNil(store.edit(note, text: "First draft"))
        XCTAssertEqual(note.text, "First draft")
        XCTAssertEqual(note.metadata["characterCount"], .int(11))
        XCTAssertEqual(fixture.allEvents.map(\.id), [note.id])
    }

    func testEditingASentEventChangesTheCopyAndQueuesAnEdit() throws {
        let trip = fixture.trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let note = fixture.attempted(.note, text: "Old")
        fixture.trips.endTrip()
        fixture.trips.startTrip(named: "Osaka", publishWhileLive: true)

        let edit = try envelope(store.edit(note, text: " New "))

        XCTAssertEqual(note.text, "New")
        XCTAssertEqual(note.status, .sent)
        XCTAssertEqual(edit.type, "event_edit")
        XCTAssertEqual(edit.text, "New")
        XCTAssertEqual(edit.tripId, trip.id.uuidString.lowercased(), "the target's trip, not the active one")
        XCTAssertEqual(edit.meta, ["targetEventId": .string(note.id.uuidString.lowercased())])
    }

    func testEditingAnUntrippedEventDuringATripStaysUntripped() throws {
        let note = fixture.attempted(.note, text: "Old")
        fixture.trips.startTrip(named: "Kyoto", publishWhileLive: true)
        XCTAssertNil(try envelope(store.edit(note, text: "New")).tripId)
    }

    func testClearingACaptionSendsEmptyText() throws {
        let photo = fixture.attempted(.photo, text: "Caption")
        let edit = try envelope(store.edit(photo, text: ""))
        XCTAssertEqual(edit.text, "")
        XCTAssertNil(photo.text)
    }

    func testFailedAndInFlightEventsMayHaveArrivedSoTheyQueueAnEdit() {
        for status in [EventStatus.failed, .sending, .pending] {
            let note = fixture.attempted(.note, text: "Old", status: status)
            XCTAssertNotNil(store.edit(note, text: "New"), "\(status)")
        }
    }

    func testUnchangedTextAndFixedTypesQueueNothing() {
        let note = fixture.attempted(.note, text: "Same")
        XCTAssertNil(store.edit(note, text: "Same "))
        let fix = fixture.attempted(.locationStream)
        XCTAssertNil(store.edit(fix, text: "Text"))
        XCTAssertNil(fix.text)
    }

    func testEditingATripStartRenamesTheTrip() throws {
        let trip = fixture.trips.startTrip(named: "Kyto", publishWhileLive: true)
        let start = fixture.attempted(.tripStart, text: "Kyto")

        XCTAssertNil(store.edit(start, text: "  "), "a trip keeps a name")
        XCTAssertEqual(fixture.trips.name(for: trip.id), "Kyto")

        let edit = try envelope(store.edit(start, text: "Kyoto"))
        XCTAssertEqual(edit.text, "Kyoto")
        XCTAssertEqual(fixture.trips.name(for: trip.id), "Kyoto")
        XCTAssertEqual(start.metadata["name"], .string("Kyoto"))
    }

    /// `revise` checks changes built by hand, besides those from `between`.
    func testReviseRefusesTextTheEventCannotTake() {
        let trip = fixture.trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let start = sentEvent(.tripStart, text: "Kyoto")
        let fix = sentEvent(.locationStream, metadata: capturedFix)

        XCTAssertNil(store.revise(start, EventChanges(text: ""), zones: noZones), "a trip keeps a name")
        XCTAssertNil(store.revise(fix, EventChanges(text: "Text"), zones: noZones))

        XCTAssertEqual(start.text, "Kyoto")
        XCTAssertEqual(fixture.trips.name(for: trip.id), "Kyoto")
        XCTAssertNil(fix.text)
        XCTAssertEqual(fixture.allEvents.count, 2, "no edit is queued")
    }

    // MARK: Moving in time and place

    func testMovingASentEventQueuesAnEditWithTheNewTime() throws {
        let trip = fixture.trips.startTrip(named: "Kyoto", publishWhileLive: true, at: tripStart)
        let note = sentEvent(.note, at: tripStart + 3_600, text: "Lunch", tzOffsetMin: 540)
        fixture.trips.endTrip(at: tripStart + 7_200)
        let newTime = tripStart + 1_800.25

        let edit = try envelope(store.revise(note, EventChanges(createdAt: newTime), zones: noZones))

        XCTAssertEqual(edit.type, "event_edit")
        XCTAssertNil(edit.text, "the text is unchanged")
        XCTAssertNil(try wireJSON(edit)["text"], "the server reads a missing text as null")
        XCTAssertEqual(edit.tripId, trip.id.uuidString.lowercased())
        XCTAssertEqual(edit.meta, ["targetEventId": .string(note.wireID),
                                   "newCreatedAt": .string(Formatters.iso(newTime))])
        XCTAssertEqual(note.createdAt, newTime)
        XCTAssertEqual(note.tzOffsetMin, 540, "the event keeps the zone it was captured in")
        XCTAssertEqual(note.text, "Lunch")
    }

    func testMovingAnEventNeverAttemptedStaysLocal() throws {
        let takenAt = Date() - 3_600
        let note = store.create(type: .note, createdAt: takenAt, text: "Draft")

        XCTAssertNil(store.revise(note, EventChanges(createdAt: takenAt - 600, place: kyoto), zones: noZones))

        XCTAssertEqual(fixture.allEvents.map(\.id), [note.id], "no edit is queued")
        XCTAssertEqual(note.createdAt, takenAt - 600)
        let upload = EnvelopeBuilder.envelope(for: note)
        XCTAssertEqual(upload.createdAt, Formatters.iso(takenAt - 600), "it goes out with its new time")
        XCTAssertEqual(upload.meta?["latitude"], .double(35.011636))
        XCTAssertEqual(upload.meta?["longitude"], .double(135.768029))
    }

    func testChangingPlaceReplacesCoordinatesAndDropsSensorReadings() throws {
        let note = sentEvent(.note, text: "Hello", metadata: capturedFix)

        let edit = try envelope(store.revise(note, EventChanges(place: kyoto), zones: noZones))

        XCTAssertNil(edit.text)
        XCTAssertNil(edit.meta?["newCreatedAt"])
        XCTAssertEqual(edit.meta?["place"], .object(["lat": .double(35.011636), "lon": .double(135.768029)]))
        XCTAssertEqual(note.latitude, 35.011636)
        XCTAssertEqual(note.longitude, 135.768029)
        for key in ["horizontalAccuracy", "altitude", "verticalAccuracy", "timestamp", "speed", "course"] {
            XCTAssertNil(note.metadata[key], "\(key) described the old fix")
        }
        XCTAssertEqual(note.metadata["characterCount"], .int(5))
        XCTAssertNotNil(note.metadata["device"])
    }

    func testRemovingPlaceSendsNull() throws {
        let photo = sentEvent(.photo, text: "Harbor", metadata: capturedFix)

        let edit = try envelope(store.revise(photo, EventChanges(place: .nowhere), zones: noZones))

        XCTAssertEqual(edit.meta?["place"], .null)
        let meta = try XCTUnwrap(try wireJSON(edit)["meta"] as? [String: Any])
        XCTAssertTrue(meta["place"] is NSNull, "sent as null, which removes the place")
        XCTAssertNil(photo.coordinate)
        XCTAssertNil(photo.metadata["horizontalAccuracy"])
        XCTAssertEqual(photo.place, .nowhere)
    }

    func testALocationCanMoveButKeepsAPlace() throws {
        let fix = sentEvent(.location, metadata: capturedFix)

        XCTAssertNil(store.revise(fix, EventChanges(place: .nowhere), zones: noZones))
        XCTAssertNotNil(fix.coordinate)
        XCTAssertEqual(fixture.allEvents.count, 1)

        let edit = try envelope(store.revise(fix, EventChanges(place: kyoto), zones: noZones))
        XCTAssertEqual(edit.meta?["place"], .object(["lat": .double(35.011636), "lon": .double(135.768029)]))
    }

    func testBetweenLeavesOutTheRemovalOfALocationsPlace() {
        let fix = sentEvent(.location, metadata: capturedFix)
        XCTAssertTrue(EventChanges.between(fix, text: "", createdAt: fix.createdAt, place: .nowhere).isEmpty)
    }

    func testTextTimeAndPlaceTravelInOneEdit() throws {
        let takenAt = Date() - 3_600
        let note = sentEvent(.note, at: takenAt, text: "Old")

        let changes = EventChanges.between(note, text: " New ", createdAt: takenAt - 60, place: kyoto)
        let edit = try envelope(store.revise(note, changes, zones: noZones))

        XCTAssertEqual(changes, EventChanges(text: "New", createdAt: takenAt - 60, place: kyoto))
        XCTAssertEqual(edit.text, "New")
        XCTAssertEqual(edit.meta?["newCreatedAt"], .string(Formatters.iso(takenAt - 60)))
        XCTAssertEqual(edit.meta?["place"], .object(["lat": .double(35.011636), "lon": .double(135.768029)]))
        XCTAssertEqual(fixture.allEvents.filter { $0.type == .eventEdit }.count, 1)
        XCTAssertEqual(note.text, "New")
        XCTAssertEqual(note.createdAt, takenAt - 60)
        XCTAssertEqual(note.place, kyoto)
    }

    func testUnchangedFieldsQueueNothing() {
        let note = sentEvent(.note, text: "Same", metadata: capturedFix)

        let unchanged = EventChanges.between(note, text: "Same ", createdAt: note.createdAt, place: note.place)
        XCTAssertTrue(unchanged.isEmpty)
        XCTAssertNil(store.revise(note, unchanged, zones: noZones))
        XCTAssertEqual(fixture.allEvents.count, 1)

        let movedOnly = EventChanges.between(note, text: "Same", createdAt: note.createdAt - 60, place: note.place)
        XCTAssertEqual(movedOnly, EventChanges(createdAt: note.createdAt - 60), "only the time changed")
    }

    /// The picker rounds to 6 decimals, and a captured fix has more. Picking
    /// the spot where the map opened keeps the fix and its readings.
    func testPickingTheEventsOwnPlaceChangesNothing() {
        let photo = sentEvent(.photo, text: "Harbor",
                              metadata: ["latitude": 35.00392134871, "longitude": 135.77844219032, "altitude": 41.2])
        let picked = PlaceEdit.picked(latitude: 35.00392134871, longitude: 135.77844219032)
        XCTAssertNotEqual(picked, photo.place)

        XCTAssertTrue(EventChanges.between(photo, text: "Harbor", createdAt: photo.createdAt, place: picked).isEmpty)
    }

    func testATripStartKeepsItsTime() {
        let trip = fixture.trips.startTrip(named: "Kyoto", publishWhileLive: true, at: tripStart)
        let marker = sentEvent(.tripStart, at: tripStart, text: "Kyoto")

        XCTAssertTrue(EventChanges.between(marker, text: "Kyoto", createdAt: tripStart + 600, place: kyoto).isEmpty)
        XCTAssertNil(store.revise(marker, EventChanges(createdAt: tripStart + 600), zones: noZones))
        XCTAssertNil(store.revise(marker, EventChanges(text: "Kyōto", createdAt: tripStart + 600), zones: noZones),
                     "no part of a refused edit applies")

        XCTAssertEqual(marker.createdAt, tripStart)
        XCTAssertEqual(marker.text, "Kyoto")
        XCTAssertEqual(fixture.trips.name(for: trip.id), "Kyoto")
        XCTAssertEqual(fixture.allEvents.count, 1)
    }

    func testATimeOutsideItsTripIsRefused() throws {
        fixture.trips.startTrip(named: "Kyoto", publishWhileLive: true, at: tripStart)
        let note = sentEvent(.note, at: tripStart + 3_600, text: "Lunch")
        fixture.trips.endTrip(at: tripStart + 7_200)

        XCTAssertNil(store.revise(note, EventChanges(createdAt: tripStart - 60), zones: noZones), "before the trip")
        XCTAssertNil(store.revise(note, EventChanges(createdAt: tripStart + 7_260), zones: noZones), "after the trip")
        XCTAssertNil(store.revise(note, EventChanges(createdAt: tripStart + 7_200), zones: noZones),
                     "the end the phone recorded, which can be later than the trip_end the server has")
        XCTAssertEqual(note.createdAt, tripStart + 3_600)
        XCTAssertEqual(fixture.allEvents.count, 1)

        XCTAssertNotNil(store.revise(note, EventChanges(createdAt: tripStart + 7_199), zones: noZones), "a second before its end")
    }

    func testAnActiveTripOffersNoTimeAfterNow() {
        fixture.trips.startTrip(named: "Kyoto", publishWhileLive: true, at: Date() - 7_200)
        let note = sentEvent(.note, at: Date() - 600, text: "Tea")

        XCTAssertNil(store.revise(note, EventChanges(createdAt: Date() + 600), zones: noZones))
        XCTAssertNotNil(store.revise(note, EventChanges(createdAt: Date() - 3_600), zones: noZones))
    }

    // MARK: Privacy zones

    /// A capture inside a zone without a decoy keeps no coordinates, and an
    /// edit cannot put them there.
    func testAPlaceInsideAZoneThatHidesLocationsIsRefused() {
        let zones = ZoneFilter(zones: [home], unconfirmed: [])
        let flat = EventChanges.Place.at(latitude: 49.291, longitude: -123.133)
        let draft = store.create(type: .note, text: "Draft")
        let photo = sentEvent(.photo, text: "Harbor", metadata: capturedFix)

        XCTAssertNil(store.revise(draft, EventChanges(place: flat), zones: zones))
        XCTAssertNil(store.revise(photo, EventChanges(text: "Home", place: flat), zones: zones))

        XCTAssertEqual(draft.place, .nowhere, "the unsent note goes out without a place")
        XCTAssertEqual(photo.place, .at(latitude: 35.003921, longitude: 135.778442))
        XCTAssertEqual(photo.text, "Harbor", "no part of a refused edit applies")
        XCTAssertEqual(fixture.allEvents.count, 2, "no edit is queued")
    }

    /// The server moves a place inside a zone with a decoy to the decoy once
    /// it has had the zone for two minutes, as for captures.
    func testAPlaceInsideAZoneWithADecoyWaitsForTheServerToHaveTheZone() throws {
        let nearTheHotel = EventChanges.Place.at(latitude: 35.0118, longitude: 135.7683)
        let photo = sentEvent(.photo, text: "Harbor", metadata: capturedFix)

        XCTAssertNil(store.revise(photo, EventChanges(place: nearTheHotel),
                                  zones: ZoneFilter(zones: [hotel], unconfirmed: [hotel.id])))
        XCTAssertEqual(fixture.allEvents.count, 1)

        let edit = try envelope(store.revise(photo, EventChanges(place: nearTheHotel),
                                             zones: ZoneFilter(zones: [hotel], unconfirmed: [])))
        XCTAssertEqual(edit.meta?["place"], .object(["lat": .double(35.0118), "lon": .double(135.7683)]),
                       "the server puts the decoy in its place")
    }

    func testWhileZonesMayBeMissingAPlaceCanOnlyBeRemoved() throws {
        let zones = ZoneFilter(zones: [], unconfirmed: [], isComplete: false)
        let photo = sentEvent(.photo, text: "Harbor", metadata: capturedFix)

        XCTAssertNil(store.revise(photo, EventChanges(place: .at(latitude: 40, longitude: -100)), zones: zones))
        XCTAssertEqual(photo.place, .at(latitude: 35.003921, longitude: 135.778442))

        let edit = try envelope(store.revise(photo, EventChanges(text: "Port", place: .nowhere), zones: zones))
        XCTAssertEqual(edit.meta?["place"], .null)
        XCTAssertEqual(photo.text, "Port")
        XCTAssertEqual(photo.place, .nowhere)
    }

    // MARK: Deleting

    func testDeletingAnEventNeverAttemptedSendsNothing() {
        let note = store.create(type: .note, text: "Draft")
        XCTAssertEqual(store.deleteEverywhere([note]).count, 0)
        XCTAssertEqual(fixture.allEvents.count, 0)
    }

    func testAQueuedDeleteOutlivesItsTarget() throws {
        let trip = fixture.trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let photo = fixture.attempted(.photo, text: "Caption", status: .failed)
        let photoId = photo.id

        let queued = store.deleteEverywhere([photo])

        XCTAssertEqual(fixture.allEvents.map(\.id), queued.map(\.id), "only the deletion is left")
        XCTAssertNil(store.event(withId: photoId))
        let delete = try envelope(fixture.allEvents.first)
        XCTAssertEqual(delete.type, "event_delete")
        XCTAssertNil(delete.text)
        XCTAssertEqual(delete.tripId, trip.id.uuidString.lowercased())
        XCTAssertEqual(delete.meta, ["targetEventId": .string(photoId.uuidString.lowercased())])
        XCTAssertEqual(fixture.allEvents.first?.status, .pending)
    }

    func testDeletingASessionQueuesOneDeletePerAttemptedFix() {
        let sent = (0..<3).map { _ in fixture.attempted(.locationStream) }
        let unsent = store.create(type: .locationStream)
        XCTAssertEqual(store.deleteEverywhere(sent + [unsent]).count, 3)
        XCTAssertEqual(fixture.allEvents.count, 3)
    }

    func testAnEventOfADeletedTripChangesOnThisPhoneOnly() {
        let trip = fixture.trips.startTrip(named: "Kyoto", publishWhileLive: true)
        let note = fixture.attempted(.note, text: "Old")
        let photo = fixture.attempted(.photo, text: "Caption")
        fixture.trips.markDeleted(trip.id)

        XCTAssertNil(store.edit(note, text: "New"))
        XCTAssertEqual(note.text, "New")
        XCTAssertNil(store.revise(note, EventChanges(place: kyoto), zones: noZones))
        XCTAssertEqual(note.place, kyoto)
        XCTAssertTrue(store.deleteEverywhere([photo]).isEmpty)
        XCTAssertEqual(fixture.allEvents.map(\.id), [note.id], "nothing is queued for a trip the server deleted")
    }

    func testTripMarkersCannotBeDeletedEverywhere() {
        let start = fixture.attempted(.tripStart, text: "Kyoto")
        XCTAssertEqual(store.deleteEverywhere([start]).count, 0)
        XCTAssertNotNil(store.event(withId: start.id))
    }

    // MARK: Housekeeping

    func testDeliveredRevisionsAreClearedAtLaunch() {
        let note = fixture.attempted(.note, text: "Old")
        let delivered = store.edit(note, text: "New")
        delivered?.status = .sent
        let waiting = store.edit(note, text: "Newer")

        store.removeDeliveredRevisions()

        XCTAssertEqual(Set(fixture.allEvents.map(\.id)), Set([note.id, waiting?.id].compactMap { $0 }))
    }
}
