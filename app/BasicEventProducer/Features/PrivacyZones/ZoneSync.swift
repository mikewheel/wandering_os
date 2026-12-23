import Foundation

/// Privacy-zone edits the server has not confirmed yet, and the merge that
/// keeps them when its list is fetched. Stored on the phone beside the zones.
/// Pure logic, covered by `ZoneSyncTests`.
///
/// A zone leaves the phone only when it was deleted here, or when the server
/// deleted it after this phone had synced it. The server's copy takes the place
/// of a stored zone that the phone can no longer read, and `lost` names what
/// the server may not have either.
struct ZoneSync: Codable, Equatable {
    /// A zone added or changed here.
    struct Edit: Codable, Equatable {
        /// The copy the edit started from; nil for a zone created here, and
        /// when this version of the app cannot read the copy. This phone's zone
        /// then goes to the server as it is.
        var base: PrivacyZone?
    }

    /// A zone added or changed here whose change is gone: the phone could no
    /// longer read the zone, and the server had not confirmed the change.
    struct LostChange: Codable, Equatable {
        var id: String
        /// The zone's name, nil when it is gone too.
        var name: String?
    }

    private(set) var edits: [String: Edit] = [:]
    private(set) var deletions: Set<String> = []
    /// Version of the last list merged, and the address it came from.
    private(set) var version: Int?
    private(set) var serverURL: String?
    /// For each zone confirmed a moment ago, the time from which every server
    /// layer has read the change. Nil until the first merge by a build that
    /// keeps settle times, and optional so that a value stored by an earlier
    /// build still decodes.
    private(set) var settledAt: [String: Date]?
    /// Ids of server zones this app version could not decode at the last merge.
    private(set) var unreadableOnServer: Set<String>?
    /// Set while the phone may lack zones, or changes to them, that no sync
    /// brings back; empty when nothing says which. Optional like `settledAt`.
    private(set) var lost: [LostChange]?

    /// How long after a confirmed change a server layer may still answer from
    /// the list it read before. The MCP server caches the list for 60 s and
    /// answers within its Lambda's 29-second timeout, so this must exceed
    /// 89 s; the publishers and the responder read the list on every run.
    static let settleSeconds: TimeInterval = 120

    var pendingCount: Int { edits.count + deletions.count }

    /// False for a value stored by a build without settle times, which does not
    /// say how long the server has had each zone. The next merge settles every
    /// zone.
    var recordsSettling: Bool { settledAt != nil }

    /// Zones the server may not hold as the phone does: changed here and not
    /// uploaded, confirmed less than `settleSeconds` ago, or stored on the
    /// server in a form this app version cannot read. `ZoneFilter` drops
    /// positions inside them even when they have a decoy.
    func unconfirmedIDs(now: Date = Date()) -> Set<String> {
        Set(edits.keys)
            .union((settledAt ?? [:]).filter { $0.value > now }.keys)
            .union(unreadableOnServer ?? [])
    }

    /// Start the settle time for zones the server holds as of `now`.
    private mutating func settle(_ ids: some Sequence<String>, now: Date) {
        let end = now.addingTimeInterval(Self.settleSeconds)
        // An earlier settle time later than `end` was set by a clock that has
        // since moved back, and would hold its zone until the clock caught up.
        var settling = (settledAt ?? [:]).filter { $0.value > now }.mapValues { min($0, end) }
        for id in ids { settling[id] = end }
        settledAt = settling
    }

    // MARK: Local changes

    mutating func recordSave(of zone: PrivacyZone, replacing previous: PrivacyZone?) {
        guard edits[zone.id] == nil else { return }   // keep the oldest base
        edits[zone.id] = Edit(base: previous)
    }

    mutating func recordDeletion(of id: String) {
        edits[id] = nil
        deletions.insert(id)
    }

    // MARK: Stored zones that cannot be read

    /// Moves the changes whose zone is not in `zones`, the stored list as far as
    /// the app can read it, to `lost`. `names` has the names of the other zones
    /// by id, where they can be read.
    mutating func recordLoss(ofChangesMissingFrom zones: [PrivacyZone], names: [String: String] = [:]) {
        let readable = Set(zones.map(\.id))
        for (id, edit) in edits.sorted(by: { $0.key < $1.key }) where !readable.contains(id) {
            edits[id] = nil
            lost = (lost ?? []).filter { $0.id != id } + [LostChange(id: id, name: names[id] ?? edit.base?.name)]
        }
    }

    /// The owner has checked the list, and it has every zone.
    mutating func forgetLosses() {
        lost = nil
    }

    // MARK: Merging

    /// The server's list with local additions, changes and deletions applied.
    /// Changes the server already has are dropped from the pending set.
    ///
    /// `unreadable` holds the ids of server zones this app version cannot
    /// decode. The phone keeps filtering with its own copy of those.
    /// `isComplete` is false when `local` lacks zones that the phone had stored
    /// and could not read.
    ///
    /// Every zone whose state on the server this merge learned something new
    /// about starts its settle time at `now`.
    mutating func merge(server: [PrivacyZone], unreadable: Set<String> = [], version newVersion: Int?,
                        from url: String, into local: [PrivacyZone], isComplete: Bool = true,
                        now: Date = Date()) -> [PrivacyZone] {
        // On the first sync, after a change of server, or when the server lost its
        // list, a zone it lacks was never uploaded there, so upload it.
        let continuesLastSync = serverURL == url && (newVersion ?? 0) >= (version ?? 0)
        if !continuesLastSync {
            for zone in local where edits[zone.id] == nil { edits[zone.id] = Edit(base: zone) }
            // Zones that were in sync are sure to be in a list that goes on
            // from the last sync. This one may lack those `local` lacks.
            if !isComplete, lost == nil { lost = [] }
        }
        serverURL = url
        version = newVersion
        let pendingBefore = Set(edits.keys)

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

        // The server may have received any of these a moment ago: an edit it
        // turned out to hold, a zone whose copy here this merge changed or
        // added, a zone this app version can read again, and every zone when
        // nothing records how long the server has had it.
        let confirmed = pendingBefore.subtracting(edits.keys)
        let changed = merged.filter { localByID[$0.id] != $0 }.map(\.id)
        let readableAgain = (unreadableOnServer ?? []).subtracting(unreadable)
        let unrecorded = recordsSettling ? [] : merged.map(\.id)
        settle(confirmed.union(changed).union(readableAgain).union(unrecorded), now: now)
        unreadableOnServer = unreadable.isEmpty ? nil : unreadable
        return merged
    }

    /// Note that the server accepted `pushed` at `now`. Changes made while the upload ran stay pending.
    mutating func acknowledge(pushed: [PrivacyZone], version newVersion: Int?, local: [PrivacyZone],
                              now: Date = Date()) {
        let pushedByID = Self.byID(pushed)
        let localByID = Self.byID(local)
        let pendingBefore = Set(edits.keys)
        for id in edits.keys {
            guard let sent = pushedByID[id] else { continue }
            edits[id] = localByID[id] == sent ? nil : Edit(base: sent)
        }
        settle(pendingBefore.subtracting(edits.keys), now: now)
        deletions.formIntersection(pushedByID.keys)
        if let newVersion { version = newVersion }
    }

    private static func byID(_ zones: [PrivacyZone]) -> [String: PrivacyZone] {
        Dictionary(zones.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    }
}

extension ZoneSync.Edit {
    /// One copy that cannot be read must not take every other change with it.
    init(from decoder: Decoder) throws {
        base = try? decoder.container(keyedBy: CodingKeys.self).decodeIfPresent(PrivacyZone.self, forKey: .base)
    }
}

extension PrivacyZone {
    /// The server's copy with the parts changed here since `base`. Without a
    /// base the zone was created here and this copy stands.
    ///
    /// The parts are the name, the kind, the boundary (`center`, `radiusM` and
    /// `polygon` together) and the decoy. A boundary is taken whole, because a
    /// radius from one device and a ring from another make a shape nobody drew.
    func rebased(from base: PrivacyZone?, onto server: PrivacyZone) -> PrivacyZone {
        guard let base else { return self }
        var result = server
        if name != base.name { result.name = name }
        if kind != base.kind { result.kind = kind }
        if center != base.center || radiusM != base.radiusM || polygon != base.polygon {
            result.center = center
            result.radiusM = radiusM
            result.polygon = polygon
        }
        if maskTo != base.maskTo { result.maskTo = maskTo }
        return result
    }
}
