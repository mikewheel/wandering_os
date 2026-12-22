import Foundation

/// Something wrong with a zone under the app's rules, which are stricter than
/// the server's schema. The cases are in the order the editor shows them.
enum ZoneIssue: Equatable, Hashable {
    /// The part of the zone an issue is about.
    enum Subject { case name, boundary, decoy }

    case nameMissing
    case tooFewPoints
    case tooManyPoints
    case crossesAntimeridian
    case crossesItself
    case pinOutsideShape
    case pinNearEdge
    /// Carries the name of the zone whose decoy the boundary covers.
    case coversDecoy(String)
    case decoyOutsideZone
    case decoyNearPin
    /// Carries the name of the zone the decoy lies in.
    case decoyInOtherZone(String)

    var subject: Subject {
        switch self {
        case .nameMissing:
            return .name
        case .tooFewPoints, .tooManyPoints, .crossesAntimeridian, .crossesItself, .pinOutsideShape, .pinNearEdge,
             .coversDecoy:
            return .boundary
        case .decoyOutsideZone, .decoyNearPin, .decoyInOtherZone:
            return .decoy
        }
    }

    var message: String {
        switch self {
        case .nameMissing: return "Give the zone a name."
        case .tooFewPoints: return "Add at least 3 points."
        case .tooManyPoints: return "A shape can have at most \(ZoneDraft.maxDrawnPoints) points."
        case .crossesAntimeridian: return "A zone cannot cross the 180° meridian."
        case .crossesItself: return "The shape crosses itself. Move or delete a point."
        case .pinOutsideShape: return "The shape must contain the pin."
        case .pinNearEdge: return "Keep every edge at least \(Int(ZoneDraft.minMarginM)) m from the pin."
        case .coversDecoy(let name): return "The decoy of “\(name)” is inside this zone. A decoy is public."
        case .decoyOutsideZone: return "Put the decoy inside the zone."
        case .decoyNearPin: return "Move the decoy at least \(Int(ZoneDraft.minDecoyDistanceM)) m from the pin."
        case .decoyInOtherZone(let name): return "The decoy is inside “\(name)”. A decoy is public."
        }
    }
}

/// A privacy zone while the editor has it open: the pin (the place the zone
/// hides), the boundary, and the decoy (the public point shown in place of
/// positions inside the zone). The views call its methods and show `issues`;
/// `zone` is what Save hands to the store.
struct ZoneDraft: Equatable {
    typealias Point = PrivacyZone.Center

    enum Boundary: Equatable {
        /// A circle of `radiusM` around the pin.
        case circle
        /// A ring drawn or adjusted here, without a closing point.
        case drawn([Point])
        /// A stored ring the editor shows and saves back as it is: one with
        /// more than `maxDrawnPoints` points, or one it cannot read.
        case kept([[Double]])
    }

    static let maxDrawnPoints = 100
    /// The least distance from the pin to the boundary, and the smallest
    /// radius the slider offers. It is also the widest spacing between fixes.
    static let minMarginM: Double = 100
    static let radiusRange: ClosedRange<Double> = 100...2000
    /// The least distance from the pin to the decoy.
    static let minDecoyDistanceM: Double = 50

    /// The stored zone being edited; nil for a new zone.
    let original: PrivacyZone?
    let id: String
    var name: String
    var kind: PrivacyZone.Kind
    private(set) var center: Point
    /// The circle's radius. A drawn shape leaves it alone, so an unfinished
    /// shape can go back to the circle it replaced.
    var radiusM: Double
    private(set) var boundary: Boundary
    private(set) var decoy: Point?
    var decoyName: String

    /// The points the stored ring had when the draft was made, which tell an
    /// untouched ring from an edited one.
    private let loadedRing: [Point]?

    // MARK: Making a draft

    init(newAt center: Point, id: String = UUID().uuidString) {
        original = nil
        self.id = id
        name = ""
        kind = .home
        self.center = ZoneGeometry.snapped(center)
        radiusM = PrivacyZone.defaultRadiusM
        boundary = .circle
        decoy = nil
        decoyName = ""
        loadedRing = nil
    }

    init(editing zone: PrivacyZone) {
        original = zone
        id = zone.id
        name = zone.name
        kind = zone.kind
        center = zone.center
        radiusM = zone.radiusM
        decoy = zone.maskTo.map { Point(lat: $0.lat, lon: $0.lon) }
        decoyName = zone.maskTo?.name ?? ""
        // A polygon of fewer than 3 entries never replaced the circle.
        if let polygon = zone.polygon, polygon.count >= 3 {
            if let ring = ZoneGeometry.openRing(polygon), ring.count <= Self.maxDrawnPoints {
                boundary = .drawn(ring)
                loadedRing = ring
            } else {
                boundary = .kept(polygon)
                loadedRing = nil
            }
        } else {
            boundary = .circle
            loadedRing = nil
        }
    }

    // MARK: Editing

    /// The points of a drawn shape; empty for a circle or a kept ring.
    var points: [Point] {
        if case .drawn(let points) = boundary { return points }
        return []
    }

    /// Replace the boundary with an empty shape to draw.
    mutating func startShape() {
        boundary = .drawn([])
    }

    /// Replace the boundary with a circle around the pin that covers the shape,
    /// in the slider's steps of 50 m. A shape of fewer than 3 points gives back
    /// the radius from before it.
    mutating func useCircle() {
        let ring: [Point]
        switch boundary {
        case .circle: return
        case .drawn(let points): ring = points
        case .kept(let stored): ring = ZoneGeometry.openRing(stored) ?? []
        }
        if ring.count >= 3 {
            let covering = ZoneGeometry.coveringRadiusM(center: center, ring: ring)
            radiusM = max((covering / 50).rounded(.up) * 50, Self.radiusRange.lowerBound)
        }
        boundary = .circle
    }

    /// Add a point after `index`, or at the end, and return its index. A point
    /// on top of the neighbour before or after it is that neighbour, and its
    /// index comes back with the shape unchanged.
    @discardableResult
    mutating func addPoint(_ point: Point, after index: Int? = nil) -> Int {
        var points = self.points
        let snapped = ZoneGeometry.snapped(point)
        let position = index.map { min(max($0 + 1, 0), points.count) } ?? points.count
        if !points.isEmpty {
            let before = (position + points.count - 1) % points.count
            let after = position % points.count
            if points[before] == snapped { return before }
            if points[after] == snapped { return after }
        }
        points.insert(snapped, at: position)
        boundary = .drawn(points)
        return position
    }

    mutating func movePoint(at index: Int, to point: Point) {
        var points = self.points
        guard points.indices.contains(index) else { return }
        points[index] = ZoneGeometry.snapped(point)
        boundary = .drawn(points)
    }

    mutating func removePoint(at index: Int) {
        var points = self.points
        guard points.indices.contains(index) else { return }
        points.remove(at: index)
        boundary = .drawn(points)
    }

    mutating func movePin(to point: Point) {
        center = ZoneGeometry.snapped(point)
    }

    /// `name` is the title of a place picked on the map. Without one the decoy
    /// keeps the name it has.
    mutating func setDecoy(_ point: Point, name: String? = nil) {
        decoy = ZoneGeometry.snapped(point)
        if let name { decoyName = name }
    }

    mutating func clearDecoy() {
        decoy = nil
        decoyName = ""
    }

    // MARK: Result

    /// The zone to save. Every part the edit left alone comes out exactly as
    /// stored: a name keeps the spaces around it, and a ring keeps its closing
    /// point and its decimals unless a point or the pin moved. A ring edited
    /// here is written open, with `radiusM` reaching its farthest point.
    var zone: PrivacyZone {
        var result = original ?? PrivacyZone(id: id, name: "", lat: center.lat, lon: center.lon, kind: kind)
        result.name = Self.entered(name, stored: original?.name)
        result.kind = kind

        switch boundary {
        case .circle:
            result.polygon = nil
            result.center = center
            result.radiusM = radiusM
        case .kept(let ring):
            result.polygon = ring
            if center != result.center {
                result.center = center
                // A ring the app cannot read leaves the radius as it was.
                if let points = ZoneGeometry.openRing(ring), points.count >= 3 {
                    result.radiusM = ZoneGeometry.coveringRadiusM(center: center, ring: points)
                }
            }
        case .drawn(let points):
            if points != loadedRing || center != result.center {
                result.polygon = ZoneGeometry.wireRing(points)
                result.center = center
                result.radiusM = ZoneGeometry.coveringRadiusM(center: center, ring: points)
            }
        }

        if let decoy {
            let label = Self.entered(decoyName, stored: original?.maskTo?.name)
            // The server refuses an empty name and accepts a missing one.
            result.maskTo = .init(lat: decoy.lat, lon: decoy.lon, name: label.isEmpty ? nil : label)
        } else {
            result.maskTo = nil
        }
        return result
    }

    /// The text without the white space around it, or the stored text when
    /// the two differ only in that white space.
    private static func entered(_ text: String, stored: String?) -> String {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let stored, stored.trimmingCharacters(in: .whitespacesAndNewlines) == trimmed else { return trimmed }
        return stored
    }

    var hasChanges: Bool { original.map { zone != $0 } ?? true }

    /// "400 m radius" or "shape, 5 points", for a row in the zone list. A kept
    /// ring is counted as stored, closing point included.
    var boundarySummary: String {
        switch boundary {
        case .circle: return "\(Int(radiusM)) m radius"
        case .drawn(let points): return "shape, \(Self.pointCount(points.count))"
        case .kept(let ring): return "shape, \(Self.pointCount(ring.count))"
        }
    }

    static func pointCount(_ count: Int) -> String {
        count == 1 ? "1 point" : "\(count) points"
    }

    // MARK: Rules

    /// Everything wrong with the draft, whether or not this edit caused it.
    /// `others` are the stored zones; the draft's own stored copy is skipped.
    func issues(among others: [PrivacyZone]) -> [ZoneIssue] {
        var found: [ZoneIssue] = []
        let result = zone
        if result.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { found.append(.nameMissing) }

        // False while a shape has too few points to enclose anything.
        var hasArea = true
        switch boundary {
        case .circle:
            if radiusM < Self.minMarginM { found.append(.pinNearEdge) }
        case .drawn(let points):
            if points.count < 3 {
                found.append(.tooFewPoints)
                hasArea = false
            } else {
                if points.count > Self.maxDrawnPoints { found.append(.tooManyPoints) }
                if ZoneGeometry.spansHalfTheGlobe(points) { found.append(.crossesAntimeridian) }
                if ZoneGeometry.crossesItself(points) { found.append(.crossesItself) }
            }
        case .kept:
            break
        }
        if hasArea, let ring = result.boundaryRing.flatMap(ZoneGeometry.openRing) {
            if !ZoneFilter.pointInZone(lat: center.lat, lon: center.lon, zone: result) {
                found.append(.pinOutsideShape)
            } else if ZoneGeometry.metersToRing(from: center, ring: ring) < Self.minMarginM {
                found.append(.pinNearEdge)
            }
        }
        // The server publishes every decoy, even one inside another zone.
        if hasArea, let other = others.first(where: { other in
            guard other.id != id, let target = other.maskTo else { return false }
            return ZoneFilter.pointInZone(lat: target.lat, lon: target.lon, zone: result)
        }) {
            found.append(.coversDecoy(other.name))
        }

        if let decoy {
            if hasArea, !ZoneFilter.pointInZone(lat: decoy.lat, lon: decoy.lon, zone: result) {
                found.append(.decoyOutsideZone)
            }
            if ZoneGeometry.meters(decoy, center) < Self.minDecoyDistanceM { found.append(.decoyNearPin) }
            if let other = others.first(where: {
                $0.id != id && ZoneFilter.pointInZone(lat: decoy.lat, lon: decoy.lon, zone: $0)
            }) {
                found.append(.decoyInOtherZone(other.name))
            }
        }
        return found
    }

    /// The issues that stop a save. A new zone is held to every rule. A stored
    /// zone is held to the rules about the parts this edit changed, so a zone
    /// written through the API that breaks an app rule can still be renamed,
    /// while changing its boundary or moving its decoy means fixing them.
    func blockingIssues(among others: [PrivacyZone]) -> [ZoneIssue] {
        let all = issues(among: others)
        guard let original else { return all }
        let result = zone
        let boundaryChanged = result.center != original.center || result.radiusM != original.radiusM
            || result.polygon != original.polygon
        let decoyMoved = result.maskTo?.lat != original.maskTo?.lat || result.maskTo?.lon != original.maskTo?.lon
        return all.filter { issue in
            switch issue.subject {
            case .name: return true
            case .boundary: return boundaryChanged
            case .decoy: return decoyMoved || boundaryChanged
            }
        }
    }

    func canSave(among others: [PrivacyZone]) -> Bool {
        blockingIssues(among: others).isEmpty && zone.wireProblems.isEmpty
    }
}

extension PrivacyZone {
    /// What the app's rules find wrong with a stored zone.
    func issues(among others: [PrivacyZone]) -> [ZoneIssue] {
        ZoneDraft(editing: self).issues(among: others)
    }

    /// The reasons `PUT /v1/privacy-zones` would answer 400 for this zone,
    /// following `zoneSchema` in services/shared/src/zones.ts. Empty for a zone
    /// the server accepts. One refused zone blocks the upload of the whole list.
    var wireProblems: [String] {
        var problems: [String] = []
        let latitudes = -90.0...90.0, longitudes = -180.0...180.0
        if id.isEmpty { problems.append("id is empty") }
        if name.isEmpty { problems.append("name is empty") }
        if !latitudes.contains(center.lat) || !longitudes.contains(center.lon) {
            problems.append("center is out of range")
        }
        if !(radiusM > 0 && radiusM.isFinite) { problems.append("radiusM is not a positive number") }
        if let polygon {
            if polygon.count < 3 { problems.append("polygon has fewer than 3 points") }
            if !polygon.allSatisfy({ $0.count == 2 && longitudes.contains($0[0]) && latitudes.contains($0[1]) }) {
                problems.append("polygon has a point that is not [lon, lat] in range")
            }
        }
        if let maskTo {
            if !latitudes.contains(maskTo.lat) || !longitudes.contains(maskTo.lon) {
                problems.append("maskTo is out of range")
            }
            if maskTo.name?.isEmpty == true { problems.append("maskTo.name is empty") }
        }
        return problems
    }
}
