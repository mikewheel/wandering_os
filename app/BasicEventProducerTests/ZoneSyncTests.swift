import XCTest
@testable import BasicEventProducer

/// Merging the server's zone list with changes made on the phone.
final class ZoneSyncTests: XCTestCase {
    private let url = "https://example.test/v1/privacy-zones"

    private func zone(_ id: String, name: String = "Zone", radiusM: Double = 400) -> PrivacyZone {
        PrivacyZone(id: id, name: name, lat: 35, lon: 139, radiusM: radiusM, kind: .lodging)
    }

    /// A phone that synced `zones` at `version` and has changed nothing since.
    private func synced(_ zones: [PrivacyZone], version: Int = 1) -> ZoneSync {
        var sync = ZoneSync()
        _ = sync.merge(server: zones, version: version, from: url, into: [])
        return sync
    }

    // MARK: Nothing pending

    func testServerListReplacesAnUnchangedPhone() {
        var sync = synced([zone("a"), zone("b")])
        let merged = sync.merge(server: [zone("a", name: "Renamed")], version: 2, from: url,
                                into: [zone("a"), zone("b")])
        XCTAssertEqual(merged, [zone("a", name: "Renamed")], "b was deleted on another device")
        XCTAssertEqual(sync.pendingCount, 0)
    }

    // MARK: Additions, changes, deletions

    func testAZoneAddedOfflineSurvivesTheMerge() {
        var sync = synced([zone("a")])
        sync.recordSave(of: zone("new"), replacing: nil)
        let merged = sync.merge(server: [zone("a"), zone("c")], version: 2, from: url,
                                into: [zone("a"), zone("new")])
        XCTAssertEqual(merged.map(\.id), ["a", "c", "new"])
        XCTAssertEqual(sync.pendingCount, 1)
    }

    func testAZoneChangedHereStaysEvenIfDeletedOnTheServer() {
        var sync = synced([zone("a")])
        sync.recordSave(of: zone("a", radiusM: 800), replacing: zone("a"))
        let merged = sync.merge(server: [], version: 2, from: url, into: [zone("a", radiusM: 800)])
        XCTAssertEqual(merged, [zone("a", radiusM: 800)])
        XCTAssertEqual(sync.pendingCount, 1)
    }

    func testChangesOnBothSidesMergeFieldByField() {
        var sync = synced([zone("a")])
        let mine = zone("a", name: "Ryokan")
        sync.recordSave(of: mine, replacing: zone("a"))

        var theirs = zone("a", radiusM: 800)
        theirs.polygon = [[139, 35], [139.1, 35], [139.1, 35.1]]
        theirs.maskTo = .init(lat: 36, lon: 140, name: "Station")
        let merged = sync.merge(server: [theirs], version: 2, from: url, into: [mine])

        XCTAssertEqual(merged.first?.name, "Ryokan")
        XCTAssertEqual(merged.first?.radiusM, 800, "a rename must not shrink the zone")
        XCTAssertEqual(merged.first?.polygon, theirs.polygon)
        XCTAssertEqual(merged.first?.maskTo, theirs.maskTo)
    }

    // MARK: The boundary merges as one unit

    /// The zone redrawn on another device: a ring with a new pin and radius.
    private func redrawn(_ zone: PrivacyZone) -> PrivacyZone {
        var theirs = zone
        theirs.center = .init(lat: 35.01, lon: 139.01)
        theirs.polygon = [[139.0, 35.0], [139.02, 35.0], [139.02, 35.02], [139.0, 35.02]]
        theirs.radiusM = 1600
        return theirs
    }

    func testABoundaryChangedOnBothSidesIsThePhonesWholeBoundary() {
        var sync = synced([zone("a")])
        let mine = zone("a", radiusM: 600)
        sync.recordSave(of: mine, replacing: zone("a"))
        var theirs = redrawn(zone("a"))
        theirs.name = "Renamed elsewhere"

        let merged = sync.merge(server: [theirs], version: 2, from: url, into: [mine])
        XCTAssertEqual(merged.first?.radiusM, 600)
        XCTAssertEqual(merged.first?.center, mine.center, "the pin goes with the radius")
        XCTAssertNil(merged.first?.polygon, "their ring does not stay with this radius")
        XCTAssertEqual(merged.first?.name, "Renamed elsewhere")
    }

    func testARenameHereKeepsTheirWholeBoundary() {
        var sync = synced([zone("a")])
        let mine = zone("a", name: "Ryokan")
        sync.recordSave(of: mine, replacing: zone("a"))
        let theirs = redrawn(zone("a"))

        let merged = sync.merge(server: [theirs], version: 2, from: url, into: [mine])
        var expected = theirs
        expected.name = "Ryokan"
        XCTAssertEqual(merged, [expected])
    }

    func testADecoySetHereRidesOnTheirBoundary() {
        var sync = synced([zone("a")])
        var mine = zone("a")
        mine.maskTo = .init(lat: 35.005, lon: 139.005, name: "Station")
        sync.recordSave(of: mine, replacing: zone("a"))
        let theirs = redrawn(zone("a"))

        let merged = sync.merge(server: [theirs], version: 2, from: url, into: [mine])
        var expected = theirs
        expected.maskTo = mine.maskTo
        XCTAssertEqual(merged, [expected])
    }

    func testTheOldestBaseIsKeptAcrossSeveralEdits() {
        var sync = synced([zone("a")])
        let first = zone("a", name: "Ryokan")
        let second = zone("a", name: "Ryokan", radiusM: 600)
        sync.recordSave(of: first, replacing: zone("a"))
        sync.recordSave(of: second, replacing: first)
        let merged = sync.merge(server: [zone("a")], version: 1, from: url, into: [second])
        XCTAssertEqual(merged, [second])
    }

    func testADeletionHereRemovesTheServerCopy() {
        var sync = synced([zone("a"), zone("b")])
        sync.recordDeletion(of: "a")
        let merged = sync.merge(server: [zone("a"), zone("b")], version: 1, from: url, into: [zone("b")])
        XCTAssertEqual(merged.map(\.id), ["b"])
        XCTAssertEqual(sync.pendingCount, 1)
    }

    func testChangesTheServerAlreadyHasAreNoLongerPending() {
        var sync = synced([zone("gone")])
        sync.recordSave(of: zone("new"), replacing: nil)   // uploaded, but the reply was lost
        sync.recordDeletion(of: "gone")
        _ = sync.merge(server: [zone("new")], version: 2, from: url, into: [zone("new")])
        XCTAssertEqual(sync.pendingCount, 0)
    }

    // MARK: Lists that do not follow from the last sync

    func testFirstSyncAfterUpdatingKeepsZonesTheServerLacks() {
        var sync = ZoneSync()
        let merged = sync.merge(server: [zone("a", radiusM: 800)], version: 4, from: url,
                                into: [zone("a"), zone("offline")])
        XCTAssertEqual(merged, [zone("a", radiusM: 800), zone("offline")])
        XCTAssertEqual(sync.pendingCount, 1)
    }

    func testAnotherOrEmptiedServerCannotDropZones() {
        let mine = [zone("a"), zone("b")]
        var moved = synced(mine, version: 3)
        XCTAssertEqual(moved.merge(server: [], version: 9, from: "http://other.test/privacy-zones", into: mine), mine)
        XCTAssertEqual(moved.pendingCount, 2)

        var emptied = synced(mine, version: 3)
        XCTAssertEqual(emptied.merge(server: [], version: 0, from: url, into: mine), mine)
        var versionless = synced(mine, version: 3)
        XCTAssertEqual(versionless.merge(server: [], version: nil, from: url, into: mine), mine)
    }

    func testAZoneTheAppCanNoLongerReadKeepsFilteringHere() {
        var sync = synced([zone("a"), zone("b")])
        let merged = sync.merge(server: [zone("b")], unreadable: ["a"], version: 2, from: url,
                                into: [zone("a"), zone("b")])
        XCTAssertEqual(Set(merged.map(\.id)), ["a", "b"])
        XCTAssertEqual(sync.pendingCount, 0)
    }

    // MARK: Stored zones that cannot be read

    func testAChangeWhoseZoneCannotBeReadIsLost() throws {
        var sync = synced([zone("a", name: "Hotel")])
        sync.recordSave(of: zone("a", name: "Hotel", radiusM: 800), replacing: zone("a", name: "Hotel"))
        for id in ["b", "c", "readable"] { sync.recordSave(of: zone(id), replacing: nil) }

        sync.recordLoss(ofChangesMissingFrom: [zone("readable")], names: ["b": "Camp"])
        XCTAssertEqual(sync.lost, [.init(id: "a", name: "Hotel"), .init(id: "b", name: "Camp"), .init(id: "c")])
        XCTAssertEqual(Set(sync.edits.keys), ["readable"])

        _ = sync.merge(server: [zone("a", name: "Hotel")], version: 1, from: url, into: [zone("readable")])
        XCTAssertEqual(sync.lost?.map(\.id), ["a", "b", "c"], "no sync brings them back")
        XCTAssertEqual(try JSONDecoder().decode(ZoneSync.self, from: JSONEncoder().encode(sync)), sync)

        sync.forgetLosses()
        XCTAssertNil(sync.lost)
    }

    func testOnlyAListThatGoesOnFromTheLastSyncHasEveryZoneThatWasInSync() {
        func lost(version: Int?, from address: String, isComplete: Bool = false) -> [ZoneSync.LostChange]? {
            var sync = synced([zone("a"), zone("b")], version: 3)
            _ = sync.merge(server: [zone("a")], version: version, from: address, into: [zone("a")], isComplete: isComplete)
            return sync.lost
        }
        XCTAssertNil(lost(version: 3, from: url))
        XCTAssertNil(lost(version: 4, from: url), "b was deleted on another device")
        XCTAssertEqual(lost(version: 1, from: url), [], "the server lost its list")
        XCTAssertEqual(lost(version: 9, from: "https://other.test/v1/privacy-zones"), [], "another server")
        XCTAssertNil(lost(version: 1, from: url, isComplete: true), "the phone uploads what the server lacks")
    }

    // MARK: After an upload

    func testAcknowledgeClearsOnlyWhatWasUploaded() {
        var sync = synced([zone("a"), zone("b")])
        sync.recordSave(of: zone("new"), replacing: nil)
        let pushed = [zone("a"), zone("b"), zone("new")]
        // While the upload runs: rename "new", delete "b", add "late".
        let renamed = zone("new", name: "Renamed")
        sync.recordSave(of: renamed, replacing: zone("new"))
        sync.recordDeletion(of: "b")
        sync.recordSave(of: zone("late"), replacing: nil)

        sync.acknowledge(pushed: pushed, version: 2, local: [zone("a"), renamed, zone("late")])

        XCTAssertEqual(Set(sync.edits.keys), ["new", "late"])
        XCTAssertEqual(sync.edits["new"]?.base, zone("new"))
        XCTAssertEqual(sync.deletions, ["b"])
        XCTAssertEqual(sync.version, 2)
    }

    func testPendingChangesRoundTripThroughStorage() throws {
        var sync = synced([zone("a")], version: 5)
        sync.recordSave(of: zone("a", name: "Ryokan"), replacing: zone("a"))
        sync.recordSave(of: zone("new"), replacing: nil)
        sync.recordDeletion(of: "b")
        let stored = try JSONEncoder().encode(sync)
        XCTAssertEqual(try JSONDecoder().decode(ZoneSync.self, from: stored), sync)
    }

    // MARK: Zones the server may not hold yet

    private let t0 = Date(timeIntervalSince1970: 1_800_000_000)
    private func after(_ seconds: TimeInterval) -> Date { t0.addingTimeInterval(seconds) }

    /// A phone that synced `zones` long enough before `t0` for all of them to count as confirmed.
    private func settled(_ zones: [PrivacyZone], version: Int = 1) -> ZoneSync {
        var sync = ZoneSync()
        _ = sync.merge(server: zones, version: version, from: url, into: [], now: after(-3600))
        return sync
    }

    private func decoy(_ zone: PrivacyZone, lat: Double = 35.002) -> PrivacyZone {
        var masked = zone
        masked.maskTo = .init(lat: lat, lon: 139, name: nil)
        return masked
    }

    func testAnEditIsUnconfirmedUntilTheServerHasHadItForTheSettleTime() {
        var sync = settled([zone("home")])
        XCTAssertEqual(sync.unconfirmedIDs(now: t0), [])

        let masked = decoy(zone("home"))
        sync.recordSave(of: masked, replacing: zone("home"))
        XCTAssertEqual(sync.unconfirmedIDs(now: t0), ["home"])
        XCTAssertEqual(sync.unconfirmedIDs(now: after(86_400)), ["home"], "however long the phone stays offline")

        _ = sync.merge(server: [zone("home")], version: 1, from: url, into: [masked], now: after(86_400))
        XCTAssertEqual(sync.unconfirmedIDs(now: after(86_400)), ["home"], "fetched, not yet uploaded")

        sync.acknowledge(pushed: [masked], version: 2, local: [masked], now: after(86_400))
        XCTAssertEqual(sync.pendingCount, 0)
        XCTAssertEqual(sync.unconfirmedIDs(now: after(86_400 + 119)), ["home"])
        XCTAssertEqual(sync.unconfirmedIDs(now: after(86_400 + 120)), [])
        XCTAssertEqual(ZoneSync.settleSeconds, 120, "twice the MCP server's 60 s zone cache")
    }

    func testAnEditMadeDuringTheUploadStaysUnconfirmed() {
        var sync = settled([zone("home")])
        let masked = decoy(zone("home"))
        sync.recordSave(of: masked, replacing: zone("home"))
        let moved = decoy(zone("home"), lat: 35.003)
        sync.acknowledge(pushed: [masked], version: 2, local: [moved], now: t0)
        XCTAssertEqual(sync.unconfirmedIDs(now: after(3600)), ["home"])
    }

    func testAnEditTheServerAlreadyHadSettlesFromTheMergeThatFindsIt() {
        // The upload went through and its reply was lost.
        var sync = settled([zone("home")])
        let masked = decoy(zone("home"))
        sync.recordSave(of: masked, replacing: zone("home"))
        _ = sync.merge(server: [masked], version: 2, from: url, into: [masked], now: t0)
        XCTAssertEqual(sync.pendingCount, 0)
        XCTAssertEqual(sync.unconfirmedIDs(now: after(60)), ["home"])
        XCTAssertEqual(sync.unconfirmedIDs(now: after(120)), [])
    }

    func testAZoneNewToThePhoneSettlesBeforeItCounts() {
        // The first sync after an install, or a zone made on another device.
        var sync = ZoneSync()
        let masked = decoy(zone("home"))
        XCTAssertEqual(sync.merge(server: [masked], version: 3, from: url, into: [], now: t0), [masked])
        XCTAssertEqual(sync.unconfirmedIDs(now: after(30)), ["home"])
        XCTAssertEqual(sync.unconfirmedIDs(now: after(120)), [])
    }

    func testAZoneChangedElsewhereSettlesAgainAndAnUnchangedOneDoesNot() {
        let masked = decoy(zone("home"))
        var sync = settled([masked, zone("hotel")])
        _ = sync.merge(server: [masked, zone("hotel")], version: 1, from: url, into: [masked, zone("hotel")], now: t0)
        XCTAssertEqual(sync.unconfirmedIDs(now: t0), [], "nothing changed")

        let moved = decoy(zone("home"), lat: 35.003)
        XCTAssertEqual(sync.merge(server: [moved, zone("hotel")], version: 2, from: url,
                                  into: [masked, zone("hotel")], now: t0), [moved, zone("hotel")])
        XCTAssertEqual(sync.unconfirmedIDs(now: after(1)), ["home"], "the MCP server may still hold the old decoy")
        XCTAssertEqual(sync.unconfirmedIDs(now: after(120)), [])
    }

    func testAListThatDoesNotFollowFromTheLastSyncSettlesEveryZone() {
        // Another server, or one that lost its list and got it back: how long
        // it has held each zone is unknown.
        let masked = decoy(zone("home"))
        var moved = settled([masked], version: 3)
        _ = moved.merge(server: [masked], version: 1, from: "https://other.test/v1/privacy-zones", into: [masked], now: t0)
        XCTAssertEqual(moved.pendingCount, 0)
        XCTAssertEqual(moved.unconfirmedIDs(now: after(1)), ["home"])
        XCTAssertEqual(moved.unconfirmedIDs(now: after(120)), [])

        var restored = settled([masked], version: 3)
        _ = restored.merge(server: [masked], version: 1, from: url, into: [masked], now: t0)
        XCTAssertEqual(restored.unconfirmedIDs(now: after(1)), ["home"])

        var emptied = settled([masked], version: 3)
        _ = emptied.merge(server: [], version: 0, from: url, into: [masked], now: t0)
        XCTAssertEqual(emptied.unconfirmedIDs(now: after(3600)), ["home"], "pending until it is uploaded again")
    }

    func testAZoneTheAppCannotReadOnTheServerIsUnconfirmed() {
        // The server's copy may differ from the phone's in ways this version cannot see.
        let masked = decoy(zone("home"))
        var sync = settled([masked, zone("hotel")])
        _ = sync.merge(server: [zone("hotel")], unreadable: ["home"], version: 2, from: url,
                       into: [masked, zone("hotel")], now: t0)
        XCTAssertEqual(sync.unconfirmedIDs(now: after(3600)), ["home"])

        let stored = try? JSONEncoder().encode(sync)
        let reloaded = stored.flatMap { try? JSONDecoder().decode(ZoneSync.self, from: $0) }
        XCTAssertEqual(reloaded?.unconfirmedIDs(now: after(3600)), ["home"], "kept across a relaunch")

        // A later version of the app reads it again, unchanged.
        _ = sync.merge(server: [masked, zone("hotel")], version: 2, from: url,
                       into: [masked, zone("hotel")], now: after(7200))
        XCTAssertEqual(sync.unconfirmedIDs(now: after(7200 + 119)), ["home"])
        XCTAssertEqual(sync.unconfirmedIDs(now: after(7200 + 120)), [])
    }

    func testASettleTimeFarAheadIsPulledBackAtTheNextSync() {
        // The phone's clock was a day ahead when the edit was confirmed.
        var sync = settled([zone("home")])
        let masked = decoy(zone("home"))
        sync.recordSave(of: masked, replacing: zone("home"))
        sync.acknowledge(pushed: [masked], version: 2, local: [masked], now: after(86_400))
        XCTAssertEqual(sync.unconfirmedIDs(now: t0), ["home"], "the wait never ends early")

        _ = sync.merge(server: [masked], version: 2, from: url, into: [masked], now: t0)
        XCTAssertEqual(sync.unconfirmedIDs(now: after(119)), ["home"])
        XCTAssertEqual(sync.unconfirmedIDs(now: after(120)), [])
    }

    func testSettleTimesRoundTripThroughStorage() throws {
        var sync = settled([zone("home")])
        let masked = decoy(zone("home"))
        sync.recordSave(of: masked, replacing: zone("home"))
        sync.acknowledge(pushed: [masked], version: 2, local: [masked], now: t0)

        let reloaded = try JSONDecoder().decode(ZoneSync.self, from: JSONEncoder().encode(sync))
        XCTAssertEqual(reloaded, sync)
        XCTAssertEqual(reloaded.unconfirmedIDs(now: after(60)), ["home"])
        XCTAssertEqual(reloaded.unconfirmedIDs(now: after(120)), [])
    }

    func testAValueStoredBeforeSettleTimesExistedStillDecodes() throws {
        // `privacyZones.sync` as the build before decoy editing wrote it, with
        // an edit and a deletion waiting. A value that failed to decode would
        // start the phone from an empty ZoneSync and lose both.
        let stored = """
        {"deletions":["gone"],"edits":{"new":{},"z1":{"base":{"center":{"lat":37.77,"lon":-122.41},\
        "id":"z1","kind":"lodging","name":"Hotel","radiusM":400}}},\
        "serverURL":"https:\\/\\/example.test\\/v1\\/privacy-zones","version":5}
        """
        let sync = try JSONDecoder().decode(ZoneSync.self, from: Data(stored.utf8))
        XCTAssertEqual(sync.pendingCount, 3)
        XCTAssertEqual(sync.version, 5)
        XCTAssertEqual(sync.serverURL, url)
        XCTAssertEqual(sync.edits["z1"]?.base?.name, "Hotel")
        XCTAssertEqual(sync.deletions, ["gone"])
        XCTAssertEqual(sync.unconfirmedIDs(now: t0), ["z1", "new"])
        XCTAssertFalse(sync.recordsSettling, "it says nothing about how long the server has had each zone")
    }

    /// A newer version of the app edited the camp, of a kind that this version
    /// does not know, and made it a lodging. The copy the edit started from
    /// still has that kind.
    func testACopyThatCannotBeReadTakesNoOtherChangeWithIt() throws {
        let stored = """
        {"deletions":["gone"],"edits":{"camp":{"base":{"center":{"lat":36,"lon":139},"id":"camp","kind":"campsite",\
        "name":"Camp","radiusM":400}},"z1":{"base":{"center":{"lat":37.77,"lon":-122.41},"id":"z1","kind":"lodging",\
        "name":"Hotel","radiusM":400}}},"serverURL":"https:\\/\\/example.test\\/v1\\/privacy-zones","version":5}
        """
        var sync = try JSONDecoder().decode(ZoneSync.self, from: Data(stored.utf8))
        XCTAssertEqual(sync.pendingCount, 3)
        XCTAssertEqual(sync.edits["z1"]?.base?.name, "Hotel")
        XCTAssertEqual(sync.edits["camp"], ZoneSync.Edit(base: nil))

        // The server's list has the camp in a form this version can read by now.
        let camp = zone("camp", radiusM: 1_500)
        let merged = sync.merge(server: [zone("camp")], version: 6, from: url, into: [camp], now: t0)
        XCTAssertEqual(merged, [camp], "this phone's copy stands")
        XCTAssertEqual(sync.pendingCount, 1, "and is uploaded")
    }

    func testTheFirstMergeAfterAnUpdateOfTheAppSettlesEveryZone() throws {
        // The build before decoy editing synced version 5 and changed nothing since.
        let stored = #"{"deletions":[],"edits":{},"serverURL":"https:\/\/example.test\/v1\/privacy-zones","version":5}"#
        var sync = try JSONDecoder().decode(ZoneSync.self, from: Data(stored.utf8))
        XCTAssertFalse(sync.recordsSettling)

        let masked = decoy(zone("home"))
        _ = sync.merge(server: [masked], version: 5, from: url, into: [masked], now: t0)
        XCTAssertTrue(sync.recordsSettling)
        XCTAssertEqual(sync.pendingCount, 0)
        XCTAssertEqual(sync.unconfirmedIDs(now: after(119)), ["home"])
        XCTAssertEqual(sync.unconfirmedIDs(now: after(120)), [])

        _ = sync.merge(server: [masked], version: 5, from: url, into: [masked], now: after(600))
        XCTAssertEqual(sync.unconfirmedIDs(now: after(601)), [], "only the first merge")
    }
}

/// The store against a scripted server: what it sends, and what it keeps.
@MainActor
final class PrivacyZoneStoreSyncTests: XCTestCase {
    /// Holds one zone list with a version, as `/v1/privacy-zones` does.
    @MainActor
    private final class FakeServer {
        var zones: [[String: Any]] = []
        var version = 0
        var isOnline = true
        var puts: [[String: Any]] = []
        /// Runs before the next PUT is handled, then clears.
        var beforePut: (() -> Void)?

        func respond(to request: URLRequest) throws -> (Data, URLResponse) {
            guard isOnline else { throw URLError(.notConnectedToInternet) }
            if request.httpMethod == "PUT" {
                let hook = beforePut
                beforePut = nil
                hook?()
                if let expected = request.value(forHTTPHeaderField: "If-Match"), Int(expected) != version {
                    return (Data(), HTTPURLResponse.stub(409))
                }
                let body = try JSONSerialization.jsonObject(with: request.httpBody ?? Data()) as? [String: Any]
                zones = body?["zones"] as? [[String: Any]] ?? []
                version += 1
                puts.append(body ?? [:])
            }
            let reply = try JSONSerialization.data(withJSONObject: ["zones": zones, "version": version])
            return (reply, HTTPURLResponse.stub(200))
        }

        var names: [String] { zones.compactMap { $0["name"] as? String } }
    }

    private let server = FakeServer()
    private var defaults: UserDefaults!
    private var settings: AppSettings!
    /// The phone's clock, which the tests move.
    private var clock = Date(timeIntervalSince1970: 1_800_000_000)

    override func setUp() async throws {
        defaults = UserDefaults(suiteName: "PrivacyZoneStoreSyncTests-\(UUID().uuidString)")
        settings = AppSettings(defaults: defaults)
        settings.produceURLString = "https://example.test/v1/produce"
    }

    private func launch() -> PrivacyZoneStore {
        PrivacyZoneStore(settings: settings, defaults: defaults,
                         transport: { [server] in try server.respond(to: $0) },
                         now: { [unowned self] in clock })
    }

    private func wireZone(_ id: String, name: String, kind: String = "home") -> [String: Any] {
        ["id": id, "name": name, "center": ["lat": 42.0, "lon": -71.0], "radiusM": 400, "kind": kind]
    }

    /// A zone as the server stores it.
    private func wire(_ zone: PrivacyZone) throws -> [String: Any] {
        try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(zone)) as? [String: Any])
    }

    private let hotel = PrivacyZone(id: "hotel", name: "Hotel", lat: 35, lon: 139, kind: .lodging)
    /// A 400 m zone at 42, -71 whose decoy is 222 m north of the pin.
    private let decoyHome = PrivacyZone(id: "home", name: "Home", lat: 42, lon: -71, kind: .home,
                                        maskTo: .init(lat: 42.002, lon: -71, name: "Station"))
    /// 111 m north of `decoyHome`'s pin.
    private let insideHome = (lat: 42.001, lon: -71.0)

    func testAZoneMadeOfflineFiltersAtOnceAndUploadsAfterRelaunch() async {
        server.zones = [wireZone("home", name: "Home")]
        server.version = 1
        let first = launch()
        await first.sync()

        server.isOnline = false
        first.add(hotel)
        await first.sync()
        XCTAssertTrue(first.filter.excludes(lat: 35, lon: 139))
        XCTAssertEqual(first.pendingChangeCount, 1)
        XCTAssertNotNil(first.lastSyncError)

        let relaunchedOffline = launch()
        await relaunchedOffline.sync()
        XCTAssertTrue(relaunchedOffline.filter.excludes(lat: 35, lon: 139))

        server.isOnline = true
        let relaunched = launch()
        await relaunched.sync()
        XCTAssertEqual(relaunched.zones.map(\.name), ["Home", "Hotel"])
        XCTAssertEqual(server.names, ["Home", "Hotel"])
        XCTAssertEqual(relaunched.pendingChangeCount, 0)
        XCTAssertNil(relaunched.lastSyncError)
    }

    func testADeletionMadeOfflineReachesTheServer() async {
        server.zones = [wireZone("home", name: "Home"), wireZone("old", name: "Old flat")]
        server.version = 1
        let store = launch()
        await store.sync()

        server.isOnline = false
        store.remove(store.zones[1])
        await store.sync()
        server.isOnline = true
        await store.sync()

        XCTAssertEqual(store.zones.map(\.name), ["Home"])
        XCTAssertEqual(server.names, ["Home"])
    }

    func testAVersionConflictMergesAndUploadsAgain() async {
        server.version = 1
        let store = launch()
        await store.sync()

        server.beforePut = { [self] in
            server.zones = [wireZone("cabin", name: "Cabin")]
            server.version += 1
        }
        store.add(hotel)
        await store.sync()

        XCTAssertEqual(Set(server.names), ["Cabin", "Hotel"])
        XCTAssertEqual(Set(store.zones.map(\.name)), ["Cabin", "Hotel"])
        XCTAssertNil(store.lastSyncError)
    }

    func testAZoneAddedDuringAnUploadIsUploadedToo() async {
        server.version = 1
        let store = launch()
        await store.sync()

        server.beforePut = { [hotel] in
            store.add(PrivacyZone(id: "late", name: "Late", lat: hotel.center.lat, lon: 140, kind: .home))
        }
        store.add(hotel)
        await store.sync()

        XCTAssertEqual(Set(server.names), ["Hotel", "Late"])
        XCTAssertEqual(store.pendingChangeCount, 0)
    }

    func testUploadsReturnZonesThisVersionCannotRead() async throws {
        server.zones = [wireZone("camp", name: "Camp", kind: "campsite")]
        server.version = 1
        let store = launch()
        await store.sync()
        store.add(hotel)
        await store.sync()

        XCTAssertEqual(store.zones.map(\.name), ["Hotel"])
        XCTAssertEqual(Set(server.names), ["Camp", "Hotel"])
        let camp = try XCTUnwrap(server.zones.first { $0["id"] as? String == "camp" })
        XCTAssertEqual(camp["kind"] as? String, "campsite")
    }

    func testZonesStoredByAnOlderVersionAreKeptAndUploaded() async throws {
        defaults.set(try JSONEncoder().encode([hotel]), forKey: "privacyZones.list")
        defaults.set(try JSONEncoder().encode(3), forKey: "privacyZones.serverVersion")
        server.version = 3

        let store = launch()
        await store.sync()

        XCTAssertEqual(store.zones, [hotel])
        XCTAssertEqual(server.names, ["Hotel"])
    }

    // MARK: A stored list that cannot be read

    /// A phone that synced `zones` and is offline at its next launch, which
    /// cannot read the list it stored. `change` is what the owner did offline
    /// before that.
    private func launchWithoutItsZones(_ zones: [[String: Any]],
                                       after change: (PrivacyZoneStore) -> Void = { _ in }) async -> PrivacyZoneStore {
        server.zones = zones
        server.version = 1
        let earlier = launch()
        await earlier.sync()
        server.isOnline = false
        change(earlier)
        await earlier.sync()
        defaults.set(Data("[{}]".utf8), forKey: "privacyZones.list")
        let store = launch()
        await store.sync()
        return store
    }

    func testAPhoneKnowsTheZonesItStored() async {
        server.isOnline = false
        let store = launch()
        XCTAssertTrue(store.areKnown, "it has none")
        store.add(hotel)
        await store.sync()
        XCTAssertTrue(launch().areKnown)
    }

    func testAnUnreadableListIsUnknownUntilTheServersArrives() async {
        let store = await launchWithoutItsZones([wireZone("home", name: "Home")])
        XCTAssertEqual(store.gap, .unread)
        store.confirmList()
        XCTAssertFalse(store.areKnown, "there is no list to check yet")

        server.isOnline = true
        await store.sync()
        XCTAssertEqual(store.zones.map(\.name), ["Home"])
        XCTAssertTrue(store.areKnown)
        XCTAssertTrue(launch().areKnown, "at the next launch too")
    }

    func testStoringAnotherZoneDoesNotMakeAnUnreadableListKnown() async {
        let first = await launchWithoutItsZones([wireZone("home", name: "Home")])
        first.add(hotel)
        await first.sync()

        let store = launch()
        XCTAssertEqual(store.zones, [hotel])
        XCTAssertFalse(store.areKnown, "the home zone is still missing")

        server.isOnline = true
        await store.sync()
        XCTAssertEqual(store.zones.map(\.name), ["Home", "Hotel"])
        XCTAssertTrue(store.areKnown)
    }

    func testAnUnreadableListStaysUnknownWhileTheServerHasAZoneThisVersionCannotRead() async {
        let store = await launchWithoutItsZones([wireZone("home", name: "Home"),
                                                 wireZone("camp", name: "Camp", kind: "campsite")])
        server.isOnline = true
        await store.sync()
        XCTAssertEqual(store.zones.map(\.name), ["Home"])
        XCTAssertEqual(store.gap, .unread)
    }

    // MARK: Zones that no sync brings back

    /// The owner has to check the list, however often the phone syncs and
    /// launches meanwhile.
    private func assertTheOwnerHasToCheck(_ store: PrivacyZoneStore, lost: [ZoneSync.LostChange], _ why: String,
                                          file: StaticString = #filePath, line: UInt = #line) async {
        await store.sync()
        XCTAssertEqual(store.gap, .lost(lost), why, file: file, line: line)
        let relaunched = launch()
        await relaunched.sync()
        XCTAssertEqual(relaunched.gap, .lost(lost), "\(why), after a relaunch", file: file, line: line)
        XCTAssertFalse(relaunched.areKnown, why, file: file, line: line)

        relaunched.confirmList()
        XCTAssertTrue(relaunched.areKnown, why, file: file, line: line)
        XCTAssertTrue(launch().areKnown, "\(why), at the launch after that", file: file, line: line)
    }

    func testAZoneAddedOfflineAndLostWaitsForTheOwner() async {
        let store = await launchWithoutItsZones([wireZone("home", name: "Home")]) { $0.add(hotel) }
        XCTAssertEqual(store.pendingChangeCount, 0, "it no longer applies on this phone")

        server.isOnline = true
        await store.sync()
        XCTAssertEqual(store.zones.map(\.name), ["Home"])
        XCTAssertEqual(server.names, ["Home"])
        await assertTheOwnerHasToCheck(store, lost: [.init(id: "hotel")], "the server never had the hotel")
    }

    func testAZoneEnlargedOfflineAndLostWaitsForTheOwner() async throws {
        var larger = hotel
        larger.radiusM = 2_000
        let store = await launchWithoutItsZones([try wire(hotel)]) { $0.update(larger) }

        server.isOnline = true
        await store.sync()
        XCTAssertEqual(store.zones, [hotel])
        await assertTheOwnerHasToCheck(store, lost: [.init(id: "hotel", name: "Hotel")], "the server has the small circle")
    }

    /// A newer version of the app added both zones offline, one of a kind
    /// this version does not know.
    func testTheReadableZonesOfAStoredListAreKeptAndUploaded() async throws {
        server.zones = [wireZone("home", name: "Home")]
        server.version = 1
        let newer = launch()
        await newer.sync()
        server.isOnline = false
        newer.add(hotel)
        newer.add(PrivacyZone(id: "camp", name: "Camp", lat: 36, lon: 139, kind: .lodging))
        await newer.sync()
        let list = try XCTUnwrap(defaults.data(forKey: "privacyZones.list"))
        var stored = try XCTUnwrap(JSONSerialization.jsonObject(with: list) as? [[String: Any]])
        stored[2]["kind"] = "campsite"
        defaults.set(try JSONSerialization.data(withJSONObject: stored), forKey: "privacyZones.list")

        let store = launch()
        await store.sync()
        XCTAssertEqual(store.zones.map(\.name), ["Home", "Hotel"])
        XCTAssertEqual(store.gap, .unread)
        XCTAssertEqual(store.pendingChangeCount, 1)

        server.isOnline = true
        await store.sync()
        XCTAssertEqual(server.names, ["Home", "Hotel"])
        await assertTheOwnerHasToCheck(store, lost: [.init(id: "camp", name: "Camp")], "the server would refuse the camp")
    }

    func testAListThatDoesNotGoOnFromTheLastSyncWaitsForTheOwner() async {
        let store = await launchWithoutItsZones([wireZone("home", name: "Home")])
        server.isOnline = true
        server.zones = []
        server.version = 0
        await store.sync()
        XCTAssertEqual(store.zones, [])
        await assertTheOwnerHasToCheck(store, lost: [], "the server lost the zones as well")
    }

    func testWithoutAServerTheOwnerChecksTheListAtOnce() async {
        settings.produceURLString = ""
        launch().add(hotel)
        defaults.set(Data("not a list".utf8), forKey: "privacyZones.list")
        await assertTheOwnerHasToCheck(launch(), lost: [.init(id: "hotel")], "no sync will bring it back")
    }

    func testNoPlaceIsUsedUntilThePhoneHasEveryZone() async {
        let store = await launchWithoutItsZones([wireZone("home", name: "Home")]) { $0.add(hotel) }
        XCTAssertTrue(store.filter.excludes(lat: 0, lon: 0), "any place may lie in a zone that is missing")
        server.isOnline = true
        await store.sync()
        XCTAssertTrue(store.filter.excludes(lat: 0, lon: 0), "the hotel is still missing")

        store.confirmList()
        XCTAssertFalse(store.filter.excludes(lat: 0, lon: 0))
    }

    func testTheScreenSaysWhatHasToHappen() {
        let cause = "This phone could not read all of its privacy zones."
        XCTAssertEqual(PrivacyZoneStore.Gap.unread.explanation,
                       cause + " They are back once a sync has brought every zone. If this message stays after a sync, update the app.")
        XCTAssertEqual(PrivacyZoneStore.Gap.lost([]).explanation,
                       cause + " Some may be missing from the list below. Add them again, then tap “The list is complete”.")
        XCTAssertEqual(PrivacyZoneStore.Gap.lost([.init(id: "a", name: "Hotel"), .init(id: "b")]).explanation,
                       cause + " Changes that had not synced are lost: Hotel, a new zone. Make them again, add any other zone that is missing from the list below, then tap “The list is complete”.")
    }

    // MARK: Positions inside a decoy zone

    func testADecoyZoneMadeOfflineDropsUntilTheServerHasHadItForTwoMinutes() async {
        server.version = 1
        let store = launch()
        await store.sync()

        server.isOnline = false
        store.add(decoyHome)
        await store.sync()
        XCTAssertTrue(store.filter.excludes(lat: insideHome.lat, lon: insideHome.lon),
                      "the server cannot move a position to a decoy it has not been told about")
        XCTAssertTrue(store.filter.excludes(lat: 42.002, lon: -71), "the decoy lies inside the zone")
        XCTAssertTrue(store.filter.holdsBack(decoyHome))
        clock += 6 * 3600
        XCTAssertTrue(store.filter.excludes(lat: insideHome.lat, lon: insideHome.lon))

        let relaunchedOffline = launch()
        await relaunchedOffline.sync()
        XCTAssertTrue(relaunchedOffline.filter.excludes(lat: insideHome.lat, lon: insideHome.lon))

        server.isOnline = true
        await store.sync()
        XCTAssertEqual(store.pendingChangeCount, 0)
        XCTAssertEqual(server.names, ["Home"])
        XCTAssertTrue(store.filter.excludes(lat: insideHome.lat, lon: insideHome.lon),
                      "the MCP server may answer from the list it read before the upload")

        clock += 119
        let relaunched = launch()
        await relaunched.sync()
        XCTAssertTrue(relaunched.filter.excludes(lat: insideHome.lat, lon: insideHome.lon),
                      "the wait is stored with the zones")

        clock += 1
        for current in [store, relaunched] {
            XCTAssertFalse(current.filter.excludes(lat: insideHome.lat, lon: insideHome.lon))
            XCTAssertFalse(current.filter.holdsBack(decoyHome))
        }
    }

    func testADecoyZoneFetchedForTheFirstTimeWaitsTwoMinutes() async throws {
        server.zones = [try wire(decoyHome)]
        server.version = 4
        let store = launch()
        await store.sync()
        XCTAssertEqual(store.zones, [decoyHome])
        XCTAssertTrue(store.filter.excludes(lat: insideHome.lat, lon: insideHome.lon))
        clock += 120
        XCTAssertFalse(store.filter.excludes(lat: insideHome.lat, lon: insideHome.lon))
    }

    func testADecoyZoneWaitsTwoMinutesAfterTheFirstSyncOfAnUpdatedApp() async throws {
        // What the build before decoy editing stored after syncing version 7.
        // It does not say how long the server has had each zone.
        defaults.set(try JSONEncoder().encode([decoyHome]), forKey: "privacyZones.list")
        defaults.set(Data("""
        {"deletions":[],"edits":{},"serverURL":"https:\\/\\/example.test\\/v1\\/privacy-zones","version":7}
        """.utf8), forKey: "privacyZones.sync")
        server.zones = [try wire(decoyHome)]
        server.version = 7
        server.isOnline = false

        let store = launch()
        XCTAssertEqual(store.zones, [decoyHome])
        XCTAssertTrue(store.filter.excludes(lat: insideHome.lat, lon: insideHome.lon))
        await store.sync()
        clock += 3600
        XCTAssertTrue(store.filter.excludes(lat: insideHome.lat, lon: insideHome.lon), "offline")

        server.isOnline = true
        await store.sync()
        XCTAssertEqual(server.puts.count, 0, "nothing to upload")
        clock += 119
        XCTAssertTrue(store.filter.excludes(lat: insideHome.lat, lon: insideHome.lon))
        clock += 1
        XCTAssertFalse(store.filter.excludes(lat: insideHome.lat, lon: insideHome.lon))
    }

    func testAnEditWaitingAtAnUpdateOfTheAppIsStillUploaded() async throws {
        // The same stored value with a rename that had not synced.
        var renamed = decoyHome
        renamed.name = "Flat"
        defaults.set(try JSONEncoder().encode([renamed]), forKey: "privacyZones.list")
        let base = String(data: try JSONEncoder().encode(decoyHome), encoding: .utf8) ?? ""
        defaults.set(Data("""
        {"deletions":[],"edits":{"home":{"base":\(base)}},\
        "serverURL":"https:\\/\\/example.test\\/v1\\/privacy-zones","version":7}
        """.utf8), forKey: "privacyZones.sync")
        server.zones = [try wire(decoyHome)]
        server.version = 7

        let store = launch()
        XCTAssertEqual(store.pendingChangeCount, 1)
        XCTAssertTrue(store.filter.excludes(lat: insideHome.lat, lon: insideHome.lon), "changed and unconfirmed")
        await store.sync()
        XCTAssertEqual(server.names, ["Flat"])
        XCTAssertEqual(store.pendingChangeCount, 0)
        clock += 120
        XCTAssertFalse(store.filter.excludes(lat: insideHome.lat, lon: insideHome.lon))
    }

    func testEveryZoneIsUnconfirmedBeforeTheFirstMerge() async throws {
        // Zones stored by a version that kept no record of what the server holds.
        defaults.set(try JSONEncoder().encode([decoyHome]), forKey: "privacyZones.list")
        server.zones = [try wire(decoyHome)]
        server.version = 3
        server.isOnline = false

        let store = launch()
        await store.sync()
        clock += 3600
        XCTAssertTrue(store.filter.excludes(lat: insideHome.lat, lon: insideHome.lon))

        server.isOnline = true
        await store.sync()
        XCTAssertEqual(server.puts.count, 0, "the server already had the zone")
        XCTAssertTrue(store.filter.excludes(lat: insideHome.lat, lon: insideHome.lon),
                      "how long it has had the zone is unknown")
        clock += 120
        XCTAssertFalse(store.filter.excludes(lat: insideHome.lat, lon: insideHome.lon))
    }

    func testAnotherEndpointHasConfirmedNothing() async throws {
        server.zones = [try wire(decoyHome)]
        server.version = 1
        let store = launch()
        await store.sync()
        clock += 120
        XCTAssertFalse(store.filter.excludes(lat: insideHome.lat, lon: insideHome.lon))

        settings.produceURLString = "https://other.test/v1/produce"
        XCTAssertTrue(store.filter.excludes(lat: insideHome.lat, lon: insideHome.lon),
                      "captures now go to a server this phone has not synced with")
        await store.sync()
        XCTAssertTrue(store.filter.excludes(lat: insideHome.lat, lon: insideHome.lon))
        clock += 120
        XCTAssertFalse(store.filter.excludes(lat: insideHome.lat, lon: insideHome.lon))

        settings.produceURLString = ""
        XCTAssertTrue(store.filter.excludes(lat: insideHome.lat, lon: insideHome.lon),
                      "captures wait in the Outbox for an endpoint that has confirmed nothing")
    }

    func testNoOvernightPromptInsideADecoyZone() async throws {
        server.zones = [try wire(decoyHome)]
        server.version = 1
        let store = launch()
        await store.sync()
        clock += 120
        XCTAssertFalse(store.filter.excludes(lat: insideHome.lat, lon: insideHome.lon))

        // Accepting the prompt would put a zone without a decoy on top, and
        // positions there would stop being recorded.
        store.registerOvernightCamp(at: .init(latitude: insideHome.lat, longitude: insideHome.lon), locality: "Boston")
        XCTAssertNil(store.pendingPrompt)

        store.registerOvernightCamp(at: .init(latitude: 43, longitude: -71), locality: "Concord")
        XCTAssertEqual(store.pendingPrompt?.locality, "Concord")
        XCTAssertEqual(store.pendingPrompt?.detectedAt, clock)
    }

    // MARK: Saving from the editor

    func testASaveFromTheEditorKeepsWhatASyncChangedMeanwhile() async throws {
        server.zones = [try wire(hotel)]
        server.version = 1
        let store = launch()
        await store.sync()
        let opened = try XCTUnwrap(store.zones.first)

        // While the editor is open, another device renames the zone.
        var renamed = hotel
        renamed.name = "Ryokan"
        server.zones = [try wire(renamed)]
        server.version = 2
        await store.sync()
        XCTAssertEqual(store.zones, [renamed])

        var edited = opened
        edited.maskTo = .init(lat: 35.002, lon: 139, name: "Station")
        store.update(edited, openedWith: opened)
        var expected = renamed
        expected.maskTo = edited.maskTo
        XCTAssertEqual(store.zones, [expected])
        await store.sync()
        XCTAssertEqual(server.names, ["Ryokan"])
        XCTAssertEqual(store.pendingChangeCount, 0)
    }

    func testASaveFromTheEditorKeepsAZoneDeletedElsewhereMeanwhile() async throws {
        // As in a merge, a change made here outlives a deletion made elsewhere.
        server.zones = [try wire(hotel)]
        server.version = 1
        let store = launch()
        await store.sync()
        let opened = try XCTUnwrap(store.zones.first)

        server.zones = []
        server.version = 2
        await store.sync()
        XCTAssertEqual(store.zones, [])

        var edited = opened
        edited.name = "Ryokan"
        store.update(edited, openedWith: opened)
        XCTAssertEqual(store.zones, [edited])
        await store.sync()
        XCTAssertEqual(server.names, ["Ryokan"])
    }

    func testAnUntouchedSaveLeavesAZoneDeletedElsewhereDeleted() async throws {
        server.zones = [try wire(hotel)]
        server.version = 1
        let store = launch()
        await store.sync()
        let opened = try XCTUnwrap(store.zones.first)

        server.zones = []
        server.version = 2
        await store.sync()

        store.update(ZoneDraft(editing: opened).zone, openedWith: opened)
        XCTAssertEqual(store.zones, [])
        XCTAssertEqual(store.pendingChangeCount, 0)
        await store.sync()
        XCTAssertEqual(server.names, [])
    }

    // MARK: Lists the server refuses

    func testARefusedListShowsTheServersReason() async {
        server.version = 1
        let reason = "invalid zones: zones.0.polygon: Too small: expected array to have >=3 items"
        let store = PrivacyZoneStore(settings: settings, defaults: defaults) { [server] request in
            guard request.httpMethod == "PUT" else { return try server.respond(to: request) }
            return (Data(#"{"error":"\#(reason)"}"#.utf8), HTTPURLResponse.stub(400))
        }
        store.add(hotel)
        await store.sync()
        XCTAssertEqual(store.lastSyncError, "HTTP 400: \(reason)")
        XCTAssertEqual(store.pendingChangeCount, 1, "the change stays on the phone")
    }

    func testARefusedFetchShowsTheServersReason() async {
        let store = PrivacyZoneStore(settings: settings, defaults: defaults) { _ in
            (Data(#"{"error":"missing or invalid bearer token"}"#.utf8), HTTPURLResponse.stub(401))
        }
        await store.sync()
        XCTAssertEqual(store.lastSyncError, "HTTP 401: missing or invalid bearer token")
    }

    func testAZoneTheServerWouldRefuseIsNotSaved() async {
        // One refused zone would block every later upload of the list.
        server.version = 1
        let store = launch()
        await store.sync()

        let unnamed = PrivacyZone(id: "blank", name: "", lat: 35, lon: 139, kind: .home)
        store.add(unnamed)
        XCTAssertEqual(store.zones, [])

        store.add(hotel)
        await store.sync()
        var broken = hotel
        broken.maskTo = .init(lat: 35.001, lon: 139, name: "")
        store.update(broken)
        XCTAssertEqual(store.zones, [hotel])
        XCTAssertEqual(store.pendingChangeCount, 0)
    }

    func testACircleZoneIsUploadedWithItsFiveKeys() async throws {
        server.version = 1
        let store = launch()
        await store.sync()
        store.add(hotel)
        await store.sync()
        let uploaded = try XCTUnwrap((server.puts.last?["zones"] as? [[String: Any]])?.first)
        XCTAssertEqual(uploaded.keys.sorted(), ["center", "id", "kind", "name", "radiusM"],
                       "no polygon, no maskTo, no null")
    }

    func testAFailedUploadKeepsTheChange() async {
        server.version = 1
        let store = PrivacyZoneStore(settings: settings, defaults: defaults) { [server] request in
            request.httpMethod == "PUT"
                ? (Data(), HTTPURLResponse.stub(500))
                : try server.respond(to: request)
        }
        store.add(hotel)
        await store.sync()
        XCTAssertEqual(store.zones, [hotel])
        XCTAssertEqual(store.pendingChangeCount, 1)
        XCTAssertEqual(store.lastSyncError, "HTTP 500")
    }
}
