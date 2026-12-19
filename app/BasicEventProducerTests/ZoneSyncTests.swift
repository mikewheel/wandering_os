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

    override func setUp() async throws {
        defaults = UserDefaults(suiteName: "PrivacyZoneStoreSyncTests-\(UUID().uuidString)")
        settings = AppSettings(defaults: defaults)
        settings.produceURLString = "https://example.test/v1/produce"
    }

    private func launch() -> PrivacyZoneStore {
        PrivacyZoneStore(settings: settings, defaults: defaults) { [server] in try await server.respond(to: $0) }
    }

    private func wireZone(_ id: String, name: String, kind: String = "home") -> [String: Any] {
        ["id": id, "name": name, "center": ["lat": 42.0, "lon": -71.0], "radiusM": 400, "kind": kind]
    }

    private let hotel = PrivacyZone(id: "hotel", name: "Hotel", lat: 35, lon: 139, kind: .lodging)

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

    func testAFailedUploadKeepsTheChange() async {
        server.version = 1
        let store = PrivacyZoneStore(settings: settings, defaults: defaults) { [server] request in
            request.httpMethod == "PUT"
                ? (Data(), HTTPURLResponse.stub(500))
                : try await server.respond(to: request)
        }
        store.add(hotel)
        await store.sync()
        XCTAssertEqual(store.zones, [hotel])
        XCTAssertEqual(store.pendingChangeCount, 1)
        XCTAssertEqual(store.lastSyncError, "HTTP 500")
    }
}
