import Foundation

/// What one edit changes on an event: its text, its time and its place. A nil
/// field is left as it is. The server merges each field on its own, so an
/// edit carries only the fields that changed (`event_edit`, PRD §3.2).
struct EventChanges: Equatable {
    /// An event's own place.
    enum Place: Equatable {
        case at(latitude: Double, longitude: Double)
        /// No coordinates of its own.
        case nowhere

        /// The place to the 6 decimals of the map picker (`PlaceEdit.picked`).
        var snapped: Place {
            guard case .at(let latitude, let longitude) = self else { return self }
            return PlaceEdit.picked(latitude: latitude, longitude: longitude)
        }
    }

    /// The new text, without the white space around it.
    var text: String? = nil
    var createdAt: Date? = nil
    var place: Place? = nil

    var isEmpty: Bool { text == nil && createdAt == nil && place == nil }

    /// The fields of an edit that differ from the event and that its type
    /// allows to change. A trip's name that would become empty is left out.
    /// White space around the text makes no difference, and two places that
    /// agree to the picker's 6 decimals are the same place.
    static func between(_ event: Event, text: String, createdAt: Date, place: Place) -> EventChanges {
        var changes = EventChanges()
        let newText = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let oldText = (event.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if event.type.canEditText, newText != oldText, !(event.type == .tripStart && newText.isEmpty) {
            changes.text = newText
        }
        guard event.type.canMove else { return changes }
        if createdAt != event.createdAt { changes.createdAt = createdAt }
        if place.snapped != event.place.snapped, place != .nowhere || event.type.canClearPlace {
            changes.place = place
        }
        return changes
    }

    /// Whether the event's type allows every field, a trip keeps a name, a
    /// new time lies in `timeRange` (`EventTimeEdit.allowedRange`), and a new
    /// place lies where a capture would keep its coordinates
    /// (`PlaceEdit.zoneEffect`). An event deleted on the website takes no edit.
    func isAllowed(for event: Event, timeRange: ClosedRange<Date>, zones: ZoneFilter) -> Bool {
        if event.deletedOnWebsite { return false }
        if let text, !event.type.canEditText || (event.type == .tripStart && text.isEmpty) { return false }
        if createdAt != nil || place != nil, !event.type.canMove { return false }
        if case .nowhere? = place, !event.type.canClearPlace { return false }
        if let createdAt, !timeRange.contains(createdAt) { return false }
        if case .at(let latitude, let longitude)? = place,
           !PlaceEdit.zoneEffect(latitude: latitude, longitude: longitude, filter: zones).allowsPick {
            return false
        }
        return true
    }

    /// The `meta` entries of the `event_edit`, besides `targetEventId`:
    /// `newCreatedAt` for a new time, and `place` as `{lat, lon}`, or null to
    /// remove the event's own place.
    var revisionMetadata: [String: JSONValue] {
        var meta: [String: JSONValue] = [:]
        if let createdAt { meta["newCreatedAt"] = .string(Formatters.iso(createdAt)) }
        switch place {
        case .at(let latitude, let longitude)?:
            meta["place"] = .object(["lat": .double(latitude), "lon": .double(longitude)])
        case .nowhere?:
            meta["place"] = .null
        case nil:
            break
        }
        return meta
    }
}

extension EventChanges {
    /// What an `event_edit` on this phone changes, read back from its text and
    /// its `revisionMetadata`.
    init(edit: Event) {
        let meta = edit.metadata
        text = edit.text
        if case .string(let time)? = meta["newCreatedAt"] { createdAt = Formatters.iso8601.date(from: time) }
        if meta["place"] == .null {
            place = .nowhere
        } else if case .object(let point)? = meta["place"],
                  let latitude = point["lat"]?.doubleValue, let longitude = point["lon"]?.doubleValue {
            place = .at(latitude: latitude, longitude: longitude)
        }
    }
}

extension EventChanges.Place {
    /// An event's own place, from the coordinates in its metadata.
    init(metadata: [String: JSONValue]) {
        guard let latitude = metadata["latitude"]?.doubleValue, let longitude = metadata["longitude"]?.doubleValue else {
            self = .nowhere
            return
        }
        self = .at(latitude: latitude, longitude: longitude)
    }
}

extension Event {
    /// The event's own place.
    var place: EventChanges.Place { EventChanges.Place(metadata: metadata) }
}
