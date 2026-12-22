import XCTest
@testable import BasicEventProducer

/// The zone editor's model: what a `ZoneDraft` writes for a circle, a drawn
/// shape and a ring it leaves alone, and the rules it applies before a save.
final class PrivacyZoneEditorTests: XCTestCase {
    private typealias Point = ZoneDraft.Point

    private let pin = Point(lat: 42.3651, lon: -71.0645)

    private func north(_ lat: Double, _ meters: Double) -> Double { lat + meters / 111_195 }
    private func east(_ lon: Double, _ meters: Double, at lat: Double) -> Double {
        lon + meters / (111_195 * cos(lat * .pi / 180))
    }

    /// A point `north` and `east` meters from the pin.
    private func offset(north northM: Double = 0, east eastM: Double = 0) -> Point {
        Point(lat: north(pin.lat, northM), lon: east(pin.lon, eastM, at: pin.lat))
    }

    /// The corners of a square reaching `half` meters each way from `center`.
    private func square(_ half: Double, around center: Point? = nil) -> [Point] {
        let c = center ?? pin
        return [Point(lat: north(c.lat, -half), lon: east(c.lon, -half, at: c.lat)),
                Point(lat: north(c.lat, -half), lon: east(c.lon, half, at: c.lat)),
                Point(lat: north(c.lat, half), lon: east(c.lon, half, at: c.lat)),
                Point(lat: north(c.lat, half), lon: east(c.lon, -half, at: c.lat))]
    }

    /// A named draft with the given shape drawn around the pin.
    private func drawn(_ points: [Point], id: String = "drawn") -> ZoneDraft {
        var draft = ZoneDraft(newAt: pin, id: id)
        draft.name = "Flat"
        draft.startShape()
        for point in points { draft.addPoint(point) }
        return draft
    }

    private func keys(of zone: PrivacyZone) throws -> [String] {
        let object = try JSONSerialization.jsonObject(with: JSONEncoder().encode(zone))
        return try XCTUnwrap(object as? [String: Any]).keys.sorted()
    }

    // MARK: A new zone

    func testANewZoneIsACircleThatOnlyLacksAName() {
        var draft = ZoneDraft(newAt: pin, id: "new")
        XCTAssertEqual(draft.boundary, .circle)
        XCTAssertEqual(draft.radiusM, PrivacyZone.defaultRadiusM)
        XCTAssertEqual(draft.kind, .home)
        XCTAssertNil(draft.decoy)
        XCTAssertEqual(draft.issues(among: []), [.nameMissing])
        XCTAssertFalse(draft.canSave(among: []))
        XCTAssertTrue(draft.hasChanges)

        draft.name = "  Flat \n"
        XCTAssertTrue(draft.canSave(among: []))
        XCTAssertEqual(draft.zone, PrivacyZone(id: "new", name: "Flat", lat: pin.lat, lon: pin.lon, kind: .home))
        XCTAssertEqual(draft.boundarySummary, "400 m radius")
    }

    func testANameOfSpacesIsMissing() {
        var draft = ZoneDraft(newAt: pin)
        draft.name = "   "
        XCTAssertEqual(draft.issues(among: []), [.nameMissing])
        XCTAssertEqual(ZoneIssue.nameMissing.message, "Give the zone a name.")
    }

    func testThePinOfANewZoneHasSixDecimals() {
        let draft = ZoneDraft(newAt: Point(lat: 42.36510004, lon: -71.06449996))
        XCTAssertEqual(draft.center, pin)
    }

    func testACircleZoneEncodesWithItsFiveKeys() throws {
        var draft = ZoneDraft(newAt: pin)
        draft.name = "Flat"
        XCTAssertEqual(try keys(of: draft.zone), ["center", "id", "kind", "name", "radiusM"])
    }

    // MARK: Drawing a shape

    func testDrawingAShapeWritesAnOpenRingAndACoveringRadius() throws {
        var draft = ZoneDraft(newAt: pin, id: "shape")
        draft.name = "Flat"
        draft.startShape()
        XCTAssertEqual(draft.issues(among: []), [.tooFewPoints])
        XCTAssertEqual(ZoneIssue.tooFewPoints.message, "Add at least 3 points.")

        let corners = square(300)
        for (index, corner) in corners.enumerated() {
            XCTAssertEqual(draft.addPoint(corner), index)
        }
        XCTAssertEqual(draft.issues(among: []), [])
        XCTAssertTrue(draft.canSave(among: []))
        XCTAssertEqual(draft.boundarySummary, "shape, 4 points")

        let zone = draft.zone
        XCTAssertEqual(zone.center, pin)
        let ring = try XCTUnwrap(zone.polygon)
        XCTAssertEqual(ring.count, 4, "no closing point")
        XCTAssertEqual(ring[0], [ZoneGeometry.snapped(corners[0]).lon, ZoneGeometry.snapped(corners[0]).lat],
                       "longitude first")
        for value in ring.flatMap({ $0 }) {
            XCTAssertEqual((value * 1e6).rounded() / 1e6, value, "six decimals")
        }
        XCTAssertEqual(zone.radiusM, 425, "300 m each way reaches 424.3 m at the corners")
        XCTAssertEqual(zone.wireProblems, [])
    }

    func testPointsAreInsertedMovedAndDeleted() {
        var draft = drawn(square(300))
        let south = offset(north: -350)
        XCTAssertEqual(draft.addPoint(south, after: 0), 1)
        XCTAssertEqual(draft.points.count, 5)
        XCTAssertEqual(draft.points[1], ZoneGeometry.snapped(south))

        let farther = offset(north: -400)
        draft.movePoint(at: 1, to: farther)
        XCTAssertEqual(draft.points[1], ZoneGeometry.snapped(farther))
        XCTAssertTrue(draft.canSave(among: []))

        draft.removePoint(at: 1)
        XCTAssertEqual(draft.points, square(300).map(ZoneGeometry.snapped))

        draft.movePoint(at: 9, to: farther)
        draft.removePoint(at: 9)
        XCTAssertEqual(draft.points.count, 4, "an index outside the shape changes nothing")
    }

    func testAPointOnTopOfANeighbourIsNotAddedTwice() {
        var draft = drawn(square(300))
        let corners = draft.points
        XCTAssertEqual(draft.addPoint(corners[3]), 3, "the last point again")
        XCTAssertEqual(draft.addPoint(corners[0]), 0, "closing the shape by hand")
        XCTAssertEqual(draft.addPoint(corners[1], after: 1), 1)
        XCTAssertEqual(draft.addPoint(corners[2], after: 1), 2)
        XCTAssertEqual(draft.points, corners)
    }

    func testFewerThanThreePointsIsNoShape() {
        let draft = drawn(Array(square(300).prefix(2)))
        XCTAssertEqual(draft.issues(among: []), [.tooFewPoints])
        XCTAssertFalse(draft.canSave(among: []))
        XCTAssertEqual(draft.boundarySummary, "shape, 2 points")
        XCTAssertEqual(drawn([square(300)[0]]).boundarySummary, "shape, 1 point")
    }

    func testAShapeThatCrossesItselfIsRefused() {
        let corners = square(300)
        let bowTie = drawn([corners[0], corners[2], corners[1], corners[3]])
        XCTAssertTrue(bowTie.issues(among: []).contains(.crossesItself))
        XCTAssertFalse(bowTie.canSave(among: []))
        XCTAssertEqual(ZoneIssue.crossesItself.message, "The shape crosses itself. Move or delete a point.")
    }

    func testAShapeMustContainThePin() {
        let away = drawn(square(300, around: offset(north: 2000)))
        XCTAssertEqual(away.issues(among: []), [.pinOutsideShape])
        XCTAssertFalse(away.canSave(among: []))
        XCTAssertEqual(ZoneIssue.pinOutsideShape.message, "The shape must contain the pin.")
    }

    func testEveryEdgeKeepsItsDistanceFromThePin() {
        XCTAssertEqual(drawn(square(60)).issues(among: []), [.pinNearEdge])
        XCTAssertEqual(drawn(square(101)).issues(among: []), [])
        XCTAssertEqual(ZoneIssue.pinNearEdge.message, "Keep every edge at least 100 m from the pin.")

        var circle = ZoneDraft(newAt: pin)
        circle.name = "Flat"
        circle.radiusM = 60
        XCTAssertEqual(circle.issues(among: []), [.pinNearEdge], "a circle is held to the same distance")
    }

    func testAShapeHasAtMostAHundredPoints() {
        func ring(_ count: Int) -> [Point] {
            (0..<count).map { step in
                let angle = 2 * Double.pi * Double(step) / Double(count)
                return offset(north: 500 * cos(angle), east: 500 * sin(angle))
            }
        }
        XCTAssertEqual(drawn(ring(100)).issues(among: []), [])
        XCTAssertEqual(drawn(ring(101)).issues(among: []), [.tooManyPoints])
        XCTAssertEqual(ZoneIssue.tooManyPoints.message, "A shape can have at most 100 points.")
    }

    func testAShapeCannotCrossThe180thMeridian() {
        var draft = ZoneDraft(newAt: Point(lat: -16.8, lon: 179.99))
        draft.name = "Taveuni"
        draft.startShape()
        for point in [Point(lat: -16.9, lon: 179.9), Point(lat: -16.9, lon: -179.9),
                      Point(lat: -16.7, lon: -179.9), Point(lat: -16.7, lon: 179.9)] {
            draft.addPoint(point)
        }
        XCTAssertTrue(draft.issues(among: []).contains(.crossesAntimeridian))
        XCTAssertFalse(draft.canSave(among: []))
        XCTAssertEqual(ZoneIssue.crossesAntimeridian.message, "A zone cannot cross the 180° meridian.")
    }

    func testMovingThePinOfAShapeUpdatesTheCoveringRadius() {
        var draft = drawn(square(300))
        draft.movePin(to: offset(north: 100.0000004, east: 100))
        XCTAssertEqual(draft.center, ZoneGeometry.snapped(offset(north: 100, east: 100)))
        XCTAssertEqual(draft.zone.center, draft.center)
        XCTAssertEqual(draft.zone.radiusM, 566, "the far corner is 400 m away each way")
        XCTAssertEqual(draft.issues(among: []), [])
    }

    // MARK: Back to a circle

    func testACircleCoversTheShapeItReplaces() {
        var draft = drawn(square(300))
        draft.useCircle()
        XCTAssertEqual(draft.boundary, .circle)
        XCTAssertNil(draft.zone.polygon)
        XCTAssertEqual(draft.zone.radiusM, 450, "425 m rounded up to the slider's 50 m step")

        var wide = drawn(square(2500))
        wide.useCircle()
        XCTAssertEqual(wide.zone.radiusM, 3550, "wider than the slider's range")
    }

    func testAnUnfinishedShapeGivesBackTheRadiusItReplaced() {
        var draft = ZoneDraft(newAt: pin)
        draft.name = "Flat"
        draft.radiusM = 600
        draft.startShape()
        draft.addPoint(offset(north: 20))
        draft.addPoint(offset(north: -20))
        draft.useCircle()
        XCTAssertNil(draft.zone.polygon)
        XCTAssertEqual(draft.zone.radiusM, 600)
    }

    // MARK: Decoys

    func testADecoyIsWrittenWithSixDecimalsAndItsName() throws {
        var draft = ZoneDraft(newAt: pin, id: "mask")
        draft.name = "Home"
        draft.setDecoy(offset(north: 200.123456789), name: "North Station")
        XCTAssertEqual(draft.issues(among: []), [])
        XCTAssertTrue(draft.canSave(among: []))

        let decoy = try XCTUnwrap(draft.zone.maskTo)
        XCTAssertEqual(decoy.name, "North Station")
        XCTAssertEqual(Point(lat: decoy.lat, lon: decoy.lon), ZoneGeometry.snapped(offset(north: 200.123456789)))
        XCTAssertEqual(draft.zone.wireProblems, [])
    }

    func testPickingAPlaceNamesTheDecoyAndTheCrosshairKeepsTheName() {
        var draft = ZoneDraft(newAt: pin)
        draft.setDecoy(offset(north: 120), name: "Library")
        draft.setDecoy(offset(north: 150), name: "Station")
        XCTAssertEqual(draft.zone.maskTo?.name, "Station")
        draft.setDecoy(offset(north: 160))
        XCTAssertEqual(draft.zone.maskTo?.name, "Station")
    }

    func testABlankDecoyNameIsLeftOutOfTheJSON() throws {
        var draft = ZoneDraft(newAt: pin)
        draft.name = "Home"
        draft.setDecoy(offset(north: 200))
        draft.decoyName = "   "
        XCTAssertNotNil(draft.zone.maskTo)
        XCTAssertNil(draft.zone.maskTo?.name)

        let encoded = try XCTUnwrap(String(data: JSONEncoder().encode(draft.zone), encoding: .utf8))
        XCTAssertFalse(encoded.contains("null"))
        XCTAssertFalse(encoded.contains("\"name\":\"\""))
        XCTAssertEqual(try keys(of: draft.zone), ["center", "id", "kind", "maskTo", "name", "radiusM"])
    }

    func testADecoyMustLieInsideTheZone() {
        var draft = ZoneDraft(newAt: pin)
        draft.name = "Home"
        draft.setDecoy(offset(north: 600))
        XCTAssertEqual(draft.issues(among: []), [.decoyOutsideZone])
        XCTAssertFalse(draft.canSave(among: []))
        XCTAssertEqual(ZoneIssue.decoyOutsideZone.message, "Put the decoy inside the zone.")

        var shape = drawn(square(300))
        shape.setDecoy(offset(north: 350))
        XCTAssertEqual(shape.issues(among: []), [.decoyOutsideZone], "inside the covering circle, outside the shape")
        shape.setDecoy(offset(north: 250))
        XCTAssertEqual(shape.issues(among: []), [])
    }

    func testADecoyKeepsItsDistanceFromThePin() {
        var draft = ZoneDraft(newAt: pin)
        draft.name = "Home"
        draft.setDecoy(offset(north: 20))
        XCTAssertEqual(draft.issues(among: []), [.decoyNearPin])
        draft.setDecoy(offset(north: 51))
        XCTAssertEqual(draft.issues(among: []), [])
        XCTAssertEqual(ZoneIssue.decoyNearPin.message, "Move the decoy at least 50 m from the pin.")
    }

    func testADecoyStaysOutOfEveryOtherZone() {
        let hotel = PrivacyZone(id: "hotel", name: "Hotel", lat: north(pin.lat, 350), lon: pin.lon,
                                radiusM: 100, kind: .lodging)
        var draft = ZoneDraft(newAt: pin, id: "home")
        draft.name = "Home"
        draft.setDecoy(offset(north: 300))
        XCTAssertEqual(draft.issues(among: [hotel]), [.decoyInOtherZone("Hotel")])
        XCTAssertFalse(draft.canSave(among: [hotel]))
        XCTAssertEqual(draft.issues(among: [draft.zone]), [], "the zone's own stored copy is not another zone")
        XCTAssertEqual(ZoneIssue.decoyInOtherZone("Hotel").message, "The decoy is inside “Hotel”. A decoy is public.")

        draft.clearDecoy()
        XCTAssertNil(draft.zone.maskTo)
        XCTAssertEqual(draft.decoyName, "")
        XCTAssertTrue(draft.canSave(among: [hotel]))
    }

    func testAZoneStaysOffTheDecoysOfOtherZones() {
        // The server publishes a decoy wherever it lies, so a zone drawn over
        // another zone's decoy would have a published point inside it.
        let hotel = PrivacyZone(id: "hotel", name: "Hotel", lat: north(pin.lat, 600), lon: pin.lon,
                                radiusM: 400, kind: .lodging,
                                maskTo: .init(lat: north(pin.lat, 300), lon: pin.lon, name: "Station"))
        var draft = ZoneDraft(newAt: pin, id: "home")
        draft.name = "Home"
        XCTAssertEqual(draft.issues(among: [hotel]), [.coversDecoy("Hotel")])
        XCTAssertFalse(draft.canSave(among: [hotel]))
        XCTAssertEqual(ZoneIssue.coversDecoy("Hotel").message,
                       "The decoy of “Hotel” is inside this zone. A decoy is public.")

        draft.radiusM = 250
        XCTAssertEqual(draft.issues(among: [hotel]), [])

        draft.startShape()
        for corner in square(350) { draft.addPoint(corner) }
        XCTAssertEqual(draft.issues(among: [hotel]), [.coversDecoy("Hotel")])

        let stored = PrivacyZone(id: "home", name: "Home", lat: pin.lat, lon: pin.lon, radiusM: 400, kind: .home)
        var edit = ZoneDraft(editing: stored)
        XCTAssertEqual(edit.issues(among: [hotel]), [.coversDecoy("Hotel")])
        edit.name = "Flat"
        XCTAssertTrue(edit.canSave(among: [hotel]), "a rename is not held to it")
        edit.radiusM = 450
        XCTAssertFalse(edit.canSave(among: [hotel]), "a boundary change is")
    }

    func testAnUnfinishedShapeDoesNotJudgeTheDecoy() {
        var draft = ZoneDraft(newAt: pin)
        draft.name = "Home"
        draft.setDecoy(offset(north: 200))
        draft.startShape()
        draft.addPoint(offset(north: -300, east: -300))
        XCTAssertEqual(draft.issues(among: []), [.tooFewPoints])
    }

    func testShrinkingTheBoundaryPastTheDecoyIsRefused() {
        let stored = PrivacyZone(id: "home", name: "Home", lat: pin.lat, lon: pin.lon, radiusM: 400, kind: .home,
                                 maskTo: .init(lat: north(pin.lat, 200), lon: pin.lon, name: nil))
        var draft = ZoneDraft(editing: stored)
        draft.radiusM = 150
        XCTAssertEqual(draft.blockingIssues(among: []), [.decoyOutsideZone])
        XCTAssertFalse(draft.canSave(among: []))
    }

    // MARK: Zones that came from the server

    func testARenamedCircleZoneKeepsItsFiveKeys() throws {
        let json = """
        {"id": "ABCD1234-0000-4000-8000-000000000001", "name": "Hotel",
         "center": {"lat": 37.77, "lon": -122.41}, "radiusM": 400, "kind": "lodging"}
        """
        let stored = try JSONDecoder().decode(PrivacyZone.self, from: Data(json.utf8))
        var draft = ZoneDraft(editing: stored)
        XCTAssertFalse(draft.hasChanges)
        XCTAssertEqual(draft.zone, stored)

        draft.name = "Ryokan"
        XCTAssertTrue(draft.hasChanges)
        XCTAssertEqual(try keys(of: draft.zone), ["center", "id", "kind", "name", "radiusM"])
        XCTAssertEqual(draft.zone.center, stored.center)
    }

    func testNamesWithSpacesStayAsStoredUntilTheyAreEdited() {
        // The server accepts names with spaces around them. Trimming a name
        // the owner left alone would make every save a rename, which wins
        // over a rename made elsewhere when the edit is merged.
        let stored = PrivacyZone(id: "hotel", name: "Hotel ", lat: pin.lat, lon: pin.lon, radiusM: 400, kind: .lodging,
                                 maskTo: .init(lat: north(pin.lat, 200), lon: pin.lon, name: " Station "))
        var draft = ZoneDraft(editing: stored)
        XCTAssertEqual(draft.zone, stored)
        XCTAssertFalse(draft.hasChanges)

        draft.kind = .home
        var renamedElsewhere = stored
        renamedElsewhere.name = "Ryokan"
        renamedElsewhere.maskTo?.name = "North Station"
        let merged = draft.zone.rebased(from: stored, onto: renamedElsewhere)
        XCTAssertEqual(merged.name, "Ryokan")
        XCTAssertEqual(merged.maskTo?.name, "North Station")
        XCTAssertEqual(merged.kind, .home)

        draft.name = " Inn  "
        draft.decoyName = "Library "
        XCTAssertEqual(draft.zone.name, "Inn")
        XCTAssertEqual(draft.zone.maskTo?.name, "Library")

        let blank = PrivacyZone(id: "blank", name: "   ", lat: pin.lat, lon: pin.lon, kind: .home)
        XCTAssertEqual(ZoneDraft(editing: blank).issues(among: []), [.nameMissing])
    }

    /// A ring of 744 points with 15-decimal coordinates and a closing point,
    /// like a boundary imported from a public source.
    private func importedZone() -> PrivacyZone {
        var ring: [[Double]] = (0..<744).map { step in
            let angle = 2 * Double.pi * Double(step) / 744
            return [pin.lon + 0.008 * sin(angle) + 1e-13 * Double(step),
                    pin.lat + 0.004 * cos(angle) + 1e-13 * Double(step)]
        }
        ring.append(ring[0])
        return PrivacyZone(id: "0197f4a1-9999-4000-8000-000000000001", name: "West End (Boston)",
                           lat: pin.lat, lon: pin.lon, radiusM: 800, kind: .home, polygon: ring,
                           maskTo: .init(lat: 42.366389, lon: -71.062389, name: "North Station commuter rail platform"))
    }

    func testALargeRingIsKeptExactlyThroughARenameAndADecoyMove() {
        let stored = importedZone()
        var draft = ZoneDraft(editing: stored)
        XCTAssertEqual(draft.boundary, .kept(stored.polygon ?? []))
        XCTAssertEqual(draft.points, [], "the editor offers no handles for it")
        XCTAssertEqual(draft.boundarySummary, "shape, 745 points")
        XCTAssertEqual(draft.zone, stored)
        XCTAssertFalse(draft.hasChanges)
        XCTAssertEqual(draft.issues(among: []), [])

        draft.name = "West End"
        XCTAssertTrue(draft.canSave(among: []))
        XCTAssertEqual(draft.zone.polygon, stored.polygon)
        XCTAssertEqual(draft.zone.radiusM, 800)
        XCTAssertEqual(draft.zone.center, stored.center)

        draft.setDecoy(Point(lat: 42.3660, lon: -71.0630))
        XCTAssertTrue(draft.canSave(among: []))
        XCTAssertEqual(draft.zone.polygon, stored.polygon)
        XCTAssertEqual(draft.zone.maskTo?.name, stored.maskTo?.name)

        draft.setDecoy(Point(lat: 42.40, lon: -71.10))
        XCTAssertEqual(draft.blockingIssues(among: []), [.decoyOutsideZone])
    }

    func testMovingThePinOfAKeptRingKeepsTheRingAndCoversIt() {
        let stored = importedZone()
        var draft = ZoneDraft(editing: stored)
        draft.movePin(to: offset(east: 200))
        XCTAssertEqual(draft.zone.polygon, stored.polygon)
        XCTAssertEqual(draft.zone.radiusM, 858, "the west end of the ring is 657 m from the old pin")
        XCTAssertTrue(draft.canSave(among: []))
    }

    func testAKeptRingBecomesACircleThatCoversIt() {
        var draft = ZoneDraft(editing: importedZone())
        draft.useCircle()
        XCTAssertEqual(draft.boundary, .circle)
        XCTAssertNil(draft.zone.polygon)
        XCTAssertEqual(draft.zone.radiusM, 700, "the ring reaches 657 m east and west of the pin")
    }

    func testMovingThePinOfAStoredCircleMovesTheCircle() {
        let stored = PrivacyZone(id: "home", name: "Home", lat: pin.lat, lon: pin.lon, radiusM: 400, kind: .home)
        var draft = ZoneDraft(editing: stored)
        let moved = offset(north: 120.0000004, east: -80)
        draft.movePin(to: moved)
        XCTAssertTrue(draft.hasChanges)
        XCTAssertEqual(draft.zone.center, ZoneGeometry.snapped(moved))
        XCTAssertEqual(draft.zone.radiusM, 400)
        XCTAssertNil(draft.zone.polygon)
        XCTAssertTrue(draft.canSave(among: []))
    }

    func testMovingThePinOfAStoredShapeRewritesTheRingAndCoversIt() {
        let open = ZoneGeometry.wireRing(square(300).map(ZoneGeometry.snapped))
        let stored = PrivacyZone(id: "block", name: "Block", lat: pin.lat, lon: pin.lon, radiusM: 425,
                                 kind: .home, polygon: open + [open[0]])
        var draft = ZoneDraft(editing: stored)
        let moved = offset(north: 100, east: 100)
        draft.movePin(to: moved)
        XCTAssertTrue(draft.hasChanges)
        XCTAssertEqual(draft.zone.center, ZoneGeometry.snapped(moved))
        XCTAssertEqual(draft.zone.polygon, open, "written open")
        XCTAssertEqual(draft.zone.radiusM, 566, "the far corner is 400 m away each way")
        XCTAssertTrue(draft.canSave(among: []))
    }

    func testAClosedRingIsSavedClosedWhenUntouchedAndOpenWhenEdited() {
        let open = ZoneGeometry.wireRing(square(300).map(ZoneGeometry.snapped))
        let closed = open + [open[0]]
        let stored = PrivacyZone(id: "block", name: "Block", lat: pin.lat, lon: pin.lon, radiusM: 500,
                                 kind: .home, polygon: closed)
        var draft = ZoneDraft(editing: stored)
        XCTAssertEqual(draft.points.count, 4, "the closing point is not a handle")
        XCTAssertEqual(draft.boundarySummary, "shape, 4 points")
        XCTAssertEqual(draft.zone, stored)

        draft.kind = .lodging
        XCTAssertEqual(draft.zone.polygon, closed)
        XCTAssertEqual(draft.zone.radiusM, 500, "a change of kind leaves the boundary alone")

        let untouched = draft
        draft.movePoint(at: 0, to: offset(north: -400, east: -400))
        XCTAssertEqual(draft.zone.polygon?.count, 4)
        XCTAssertEqual(draft.zone.radiusM, 566)

        draft = untouched   // what Undo does
        XCTAssertEqual(draft.zone.polygon, closed)
        XCTAssertEqual(draft.zone.radiusM, 500)
    }

    func testAStoredRingKeepsItsDecimalsWhenOnlyAnotherPointMoves() {
        let precise: [[Double]] = [[-71.06812345678901, 42.36212345678901], [-71.06087654321098, 42.36212345678901],
                                   [-71.06087654321098, 42.36787654321098], [-71.06812345678901, 42.36787654321098]]
        let stored = PrivacyZone(id: "block", name: "Block", lat: pin.lat, lon: pin.lon, radiusM: 500,
                                 kind: .home, polygon: precise)
        var draft = ZoneDraft(editing: stored)
        draft.movePoint(at: 0, to: offset(north: -400, east: -400))
        XCTAssertEqual(Array(draft.zone.polygon?.dropFirst() ?? []), Array(precise.dropFirst()))
    }

    func testAZoneThatBreaksARuleCanStillBeRenamed() {
        let stored = PrivacyZone(id: "api", name: "API zone", lat: pin.lat, lon: pin.lon, radiusM: 400, kind: .home,
                                 maskTo: .init(lat: 43, lon: -72, name: "Far away"))
        var draft = ZoneDraft(editing: stored)
        XCTAssertEqual(draft.issues(among: []), [.decoyOutsideZone], "the stored problem is reported")
        XCTAssertEqual(stored.issues(among: []), [.decoyOutsideZone])
        XCTAssertEqual(draft.blockingIssues(among: []), [])

        draft.name = "Renamed"
        draft.kind = .lodging
        draft.decoyName = "Still far away"
        XCTAssertTrue(draft.canSave(among: []), "a new name, kind or decoy name is not held to the decoy's place")

        var widened = draft
        widened.radiusM = 500
        XCTAssertFalse(widened.canSave(among: []), "a boundary change must fix it")

        var moved = draft
        moved.setDecoy(Point(lat: 43.001, lon: -72))
        XCTAssertFalse(moved.canSave(among: []), "so must a decoy move")

        draft.name = "  "
        XCTAssertEqual(draft.blockingIssues(among: []), [.nameMissing])
    }

    func testAStoredShapeThatBreaksARuleBlocksOnlyABoundaryChange() {
        let tight = ZoneGeometry.wireRing(square(60).map(ZoneGeometry.snapped))
        let stored = PrivacyZone(id: "tight", name: "Tight", lat: pin.lat, lon: pin.lon, radiusM: 85,
                                 kind: .home, polygon: tight)
        var draft = ZoneDraft(editing: stored)
        XCTAssertEqual(draft.issues(among: []), [.pinNearEdge])
        draft.name = "Tighter"
        XCTAssertTrue(draft.canSave(among: []))
        draft.movePoint(at: 0, to: offset(north: -70, east: -70))
        XCTAssertFalse(draft.canSave(among: []))
    }

    func testARingWithAMalformedVertexIsKeptUntilItIsReplaced() {
        let stored = PrivacyZone(id: "odd", name: "Odd", lat: pin.lat, lon: pin.lon, radiusM: 700, kind: .home,
                                 polygon: [[pin.lon, pin.lat], [pin.lon + 0.01], [pin.lon, pin.lat + 0.01]],
                                 maskTo: .init(lat: north(pin.lat, 200), lon: pin.lon, name: nil))
        var draft = ZoneDraft(editing: stored)
        XCTAssertEqual(draft.boundary, .kept(stored.polygon ?? []))
        XCTAssertEqual(draft.issues(among: []), [], "the circle stands in for the ring")
        XCTAssertFalse(draft.canSave(among: []), "the server would refuse the ring")

        draft.movePin(to: offset(north: 30))
        XCTAssertEqual(draft.zone.radiusM, 700, "no ring to measure, so the radius stands")

        draft.useCircle()
        XCTAssertNil(draft.zone.polygon)
        XCTAssertEqual(draft.zone.radiusM, 700)
        XCTAssertTrue(draft.canSave(among: []))
    }

    func testAPolygonTooShortToBeARingLoadsAsACircle() {
        let stored = PrivacyZone(id: "short", name: "Short", lat: pin.lat, lon: pin.lon, radiusM: 300, kind: .home,
                                 polygon: [[pin.lon, pin.lat], [pin.lon + 0.01, pin.lat]])
        let draft = ZoneDraft(editing: stored)
        XCTAssertEqual(draft.boundary, .circle)
        XCTAssertNil(draft.zone.polygon)
        XCTAssertTrue(draft.canSave(among: []))
    }

    // MARK: What the server accepts

    func testADrawnZoneWritesTheSharedFixture() throws {
        // A copy of the zone in services/shared/fixtures/zone-app-drawn.json,
        // which services/shared/test/zones.test.ts checks the server accepts.
        // Change the fixture together with this copy.
        let fixture = """
        {"id": "0b8f6d52-3c1e-4a7b-9d20-5e6f7a8b9c0d", "name": "Example home", "kind": "home",
         "center": {"lat": 40, "lon": -74}, "radiusM": 477,
         "polygon": [[-74.004, 39.997], [-73.996, 39.997], [-73.996, 40.003], [-74.004, 40.003]],
         "maskTo": {"lat": 40.0015, "lon": -74.002, "name": "City library"}}
        """
        var draft = ZoneDraft(newAt: Point(lat: 40, lon: -74), id: "0b8f6d52-3c1e-4a7b-9d20-5e6f7a8b9c0d")
        draft.name = "Example home"
        draft.startShape()
        for corner in [Point(lat: 39.997, lon: -74.004), Point(lat: 39.997, lon: -73.996),
                       Point(lat: 40.003, lon: -73.996), Point(lat: 40.003, lon: -74.004)] {
            draft.addPoint(corner)
        }
        draft.setDecoy(Point(lat: 40.0015, lon: -74.002), name: "City library")
        XCTAssertEqual(draft.issues(among: []), [])

        let written = try JSONSerialization.jsonObject(with: JSONEncoder().encode(draft.zone)) as? NSDictionary
        let expected = try JSONSerialization.jsonObject(with: Data(fixture.utf8)) as? NSDictionary
        XCTAssertEqual(written, expected)
    }

    // MARK: What the server's schema refuses

    func testWireProblemsNameEachRefusedField() {
        func zone(_ change: (inout PrivacyZone) -> Void) -> PrivacyZone {
            var zone = PrivacyZone(id: "z", name: "Zone", lat: 40, lon: -74, radiusM: 400, kind: .home,
                                   polygon: [[-74.004, 39.997], [-73.996, 39.997], [-73.996, 40.003]],
                                   maskTo: .init(lat: 40.001, lon: -74.001, name: "Library"))
            change(&zone)
            return zone
        }
        XCTAssertEqual(zone { _ in }.wireProblems, [])
        XCTAssertEqual(zone { $0.polygon = nil; $0.maskTo = nil }.wireProblems, [])
        XCTAssertEqual(zone { $0.maskTo?.name = nil }.wireProblems, [])
        XCTAssertEqual(zone { $0.name = "  " }.wireProblems, [], "the server accepts a name of spaces")

        XCTAssertEqual(PrivacyZone(id: "", name: "Zone", lat: 40, lon: -74, kind: .home).wireProblems, ["id is empty"])
        XCTAssertEqual(zone { $0.name = "" }.wireProblems, ["name is empty"])
        XCTAssertEqual(zone { $0.center.lat = 90.5 }.wireProblems, ["center is out of range"])
        XCTAssertEqual(zone { $0.center.lon = -180.5 }.wireProblems, ["center is out of range"])
        XCTAssertEqual(zone { $0.center.lat = .nan }.wireProblems, ["center is out of range"])
        XCTAssertEqual(zone { $0.radiusM = 0 }.wireProblems, ["radiusM is not a positive number"])
        XCTAssertEqual(zone { $0.radiusM = -5 }.wireProblems, ["radiusM is not a positive number"])
        XCTAssertEqual(zone { $0.radiusM = .infinity }.wireProblems, ["radiusM is not a positive number"])
        XCTAssertEqual(zone { $0.radiusM = .nan }.wireProblems, ["radiusM is not a positive number"])
        XCTAssertEqual(zone { $0.polygon = [[-74.004, 39.997], [-73.996, 39.997]] }.wireProblems,
                       ["polygon has fewer than 3 points"])
        XCTAssertEqual(zone { $0.polygon = [] }.wireProblems, ["polygon has fewer than 3 points"])
        XCTAssertEqual(zone { $0.polygon?[1] = [-73.996] }.wireProblems,
                       ["polygon has a point that is not [lon, lat] in range"])
        XCTAssertEqual(zone { $0.polygon?[1] = [-73.996, 39.997, 12] }.wireProblems,
                       ["polygon has a point that is not [lon, lat] in range"])
        XCTAssertEqual(zone { $0.polygon?[1] = [39.997, -173.996] }.wireProblems,
                       ["polygon has a point that is not [lon, lat] in range"], "latitude first")
        XCTAssertEqual(zone { $0.maskTo?.lat = -91 }.wireProblems, ["maskTo is out of range"])
        XCTAssertEqual(zone { $0.maskTo?.lon = 181 }.wireProblems, ["maskTo is out of range"])
        XCTAssertEqual(zone { $0.maskTo?.name = "" }.wireProblems, ["maskTo.name is empty"])
        XCTAssertEqual(zone { $0.name = ""; $0.radiusM = 0 }.wireProblems,
                       ["name is empty", "radiusM is not a positive number"])
    }
}
