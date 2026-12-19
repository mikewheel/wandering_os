import Foundation

/// Privacy-zone edits the server has not confirmed yet, and the merge that
/// keeps them when its list is fetched. Stored on the phone beside the zones.
/// Pure logic, covered by `ZoneSyncTests`.
///
/// A zone leaves the phone only when it was deleted here, or when the server
/// deleted it after this phone had synced it.
struct ZoneSync: Codable, Equatable {
    /// A zone added or changed here.
    struct Edit: Codable, Equatable {
        /// The copy the edit started from; nil for a zone created here.
        var base: PrivacyZone?
    }

    private(set) var edits: [String: Edit] = [:]
    private(set) var deletions: Set<String> = []
    /// Version of the last list merged, and the address it came from.
    private(set) var version: Int?
    private(set) var serverURL: String?

    var pendingCount: Int { edits.count + deletions.count }

    // MARK: Local changes

    mutating func recordSave(of zone: PrivacyZone, replacing previous: PrivacyZone?) {
        guard edits[zone.id] == nil else { return }   // keep the oldest base
        edits[zone.id] = Edit(base: previous)
    }

    mutating func recordDeletion(of id: String) {
        edits[id] = nil
        deletions.insert(id)
    }

    // MARK: Merging

    /// The server's list with local additions, changes and deletions applied.
    /// Changes the server already has are dropped from the pending set.
    ///
    /// `unreadable` holds the ids of server zones this app version cannot
    /// decode. The phone keeps filtering with its own copy of those.
    mutating func merge(server: [PrivacyZone], unreadable: Set<String> = [], version newVersion: Int?,
                        from url: String, into local: [PrivacyZone]) -> [PrivacyZone] {
        // On the first sync, after a change of server, or when the server lost its
        // list, a zone it lacks was never uploaded there, so upload it.
        let continuesLastSync = serverURL == url && (newVersion ?? 0) >= (version ?? 0)
        if !continuesLastSync {
            for zone in local where edits[zone.id] == nil { edits[zone.id] = Edit(base: zone) }
        }
        serverURL = url
        version = newVersion

        let serverIDs = Set(server.map(\.id))
        let localByID = Self.byID(local)
        deletions.formIntersection(serverIDs)
        edits = edits.filter { localByID[$0.key] != nil && !unreadable.contains($0.key) }

        var merged: [PrivacyZone] = []
        for zone in server where !deletions.contains(zone.id) {
            guard let edit = edits[zone.id], let mine = localByID[zone.id] else {
                merged.append(zone)
                continue
            }
            let result = mine.rebased(from: edit.base, onto: zone)
            edits[zone.id] = result == zone ? nil : Edit(base: zone)
            merged.append(result)
        }
        merged += local.filter {
            !serverIDs.contains($0.id) && (edits[$0.id] != nil || unreadable.contains($0.id))
        }
        return merged
    }

    /// Note that the server accepted `pushed`. Changes made while the upload ran stay pending.
    mutating func acknowledge(pushed: [PrivacyZone], version newVersion: Int?, local: [PrivacyZone]) {
        let pushedByID = Self.byID(pushed)
        let localByID = Self.byID(local)
        for id in edits.keys {
            guard let sent = pushedByID[id] else { continue }
            edits[id] = localByID[id] == sent ? nil : Edit(base: sent)
        }
        deletions.formIntersection(pushedByID.keys)
        if let newVersion { version = newVersion }
    }

    private static func byID(_ zones: [PrivacyZone]) -> [String: PrivacyZone] {
        Dictionary(zones.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    }
}

extension PrivacyZone {
    /// The server's copy with the fields changed here since `base`. Without a
    /// base the zone was created here and this copy stands.
    func rebased(from base: PrivacyZone?, onto server: PrivacyZone) -> PrivacyZone {
        guard let base else { return self }
        var result = server
        if name != base.name { result.name = name }
        if center != base.center { result.center = center }
        if radiusM != base.radiusM { result.radiusM = radiusM }
        if kind != base.kind { result.kind = kind }
        if polygon != base.polygon { result.polygon = polygon }
        if maskTo != base.maskTo { result.maskTo = maskTo }
        return result
    }
}
