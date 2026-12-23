import Foundation

/// A new place for an event after capture: what the event's metadata becomes,
/// and what the privacy zones do with the spot on the published page.
enum PlaceEdit {
    /// Metadata keys that describe the fix an event was captured with, in the
    /// app's spelling (`LocationService.metadata`) and the server's. A new
    /// place replaces the coordinates, and the rest no longer describe it.
    static let fixKeys: Set<String> = [
        "latitude", "longitude", "horizontalAccuracy", "altitude", "verticalAccuracy", "timestamp", "speed", "course",
        "lat", "lon", "alt", "hAcc",
    ]

    /// The metadata of an event moved to `place`, or left without one.
    static func metadata(_ metadata: [String: JSONValue], movedTo place: EventChanges.Place) -> [String: JSONValue] {
        var moved = metadata.filter { !fixKeys.contains($0.key) }
        if case .at(let latitude, let longitude) = place {
            moved["latitude"] = .double(latitude)
            moved["longitude"] = .double(longitude)
        }
        return moved
    }

    /// A place picked on the map, to 6 decimals (about 0.1 m), as the zone
    /// editor places its points.
    static func picked(latitude: Double, longitude: Double) -> EventChanges.Place {
        let point = ZoneGeometry.snapped(PrivacyZone.Center(lat: latitude, lon: longitude))
        return .at(latitude: point.lat, longitude: point.lon)
    }

    /// The note under the place when an edit removes it. A trip page puts an
    /// event without a place of its own at the fix nearest in time within 15
    /// minutes (graph-writer anchors.ts). Outside a trip there are no fixes
    /// to borrow from.
    static func removalNote(inTrip: Bool) -> String {
        inTrip
            ? "Without a place of its own, the page puts it at the nearest position recorded within 15 minutes, if there is one."
            : "This event is not part of a trip, so the page shows it without a place."
    }

    /// "37.79972, -122.39765"
    static func shown(latitude: Double, longitude: Double) -> String {
        String(format: "%.5f, %.5f", latitude, longitude)
    }

    /// "37.7997 north, 122.3977 west", for VoiceOver.
    static func spoken(latitude: Double, longitude: Double) -> String {
        String(format: "%.4f %@, %.4f %@", abs(latitude), latitude < 0 ? "south" : "north",
               abs(longitude), longitude < 0 ? "west" : "east")
    }

    /// What the privacy zones do with a place set by an edit. The server
    /// scrubs it like any coordinate.
    enum ZoneEffect: Equatable {
        /// Outside every zone: the page shows the place.
        case clear
        /// Inside a zone that hides locations: the page would show no place.
        case hidden
        /// Inside a zone whose decoy the server may not have yet.
        case decoyNotInUse
        /// Inside a zone with a decoy: the page shows the decoy.
        case decoy
        /// Zones may be missing on the phone, so the place may be inside one.
        case zonesUnknown

        /// Whether the place can be used. Captures leave off a fix that the
        /// page would show nowhere, or unmasked because the server may not
        /// have the zone yet, and the picker refuses the same places.
        var allowsPick: Bool { self == .clear || self == .decoy }

        var message: String? {
            switch self {
            case .clear: return nil
            case .hidden: return "This spot is inside a privacy zone that hides locations."
            case .decoyNotInUse:
                return "This spot is inside a privacy zone whose decoy is not in use yet. It can be chosen two minutes after the zone has synced."
            case .decoy: return "The page will show this zone's decoy point."
            case .zonesUnknown: return ZoneFilter.incompleteNotice
            }
        }
    }

    /// The effect of the zones on a place, by the rule captures follow
    /// (`CaptureLocationPolicy.mayAttach`). A zone that hides locations wins
    /// over a decoy where zones overlap, as on the server.
    static func zoneEffect(latitude: Double, longitude: Double, filter: ZoneFilter) -> ZoneEffect {
        guard filter.isComplete else { return .zonesUnknown }
        let inside = filter.zones.filter { ZoneFilter.pointInZone(lat: latitude, lon: longitude, zone: $0) }
        if !CaptureLocationPolicy.mayAttach(lat: latitude, lon: longitude, filter: filter) {
            return inside.contains { $0.maskTo == nil } ? .hidden : .decoyNotInUse
        }
        return inside.isEmpty ? .clear : .decoy
    }
}
