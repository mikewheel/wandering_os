import Foundation

/// The fields of the edit sheet. The event can change while the sheet is open:
/// the server's answer about it arrives, or an edit that was on its way is
/// refused. A field the owner has not touched then takes the event's new value,
/// and a touched one keeps what the owner entered, so Save sends only what the
/// owner changed.
struct EventDraft: Equatable {
    /// The values an event gives to the fields.
    struct Values: Equatable {
        let text: String
        let createdAt: Date
        let place: EventChanges.Place

        init(_ event: Event) {
            text = event.text ?? ""
            createdAt = event.createdAt
            place = event.place
        }
    }

    var text: String
    /// The time on the picker, which sets minutes. The event keeps its seconds.
    var picked: Date
    var place: EventChanges.Place
    /// The event's values as the fields last followed them. A field that
    /// differs from them was touched.
    private var origin: Values

    init(_ event: Event) {
        origin = Values(event)
        (text, picked, place) = (origin.text, origin.createdAt, origin.place)
    }

    /// Takes the event's values for the untouched fields.
    mutating func follow(_ values: Values) {
        if text == origin.text { text = values.text }
        if EventTimeEdit.isSameMinute(picked, origin.createdAt) { picked = values.createdAt }
        if place.snapped == origin.place.snapped { place = values.place }
        origin = values
    }

    /// What saving changes on the event as it is now. `timeRange`: the times
    /// the API accepts (`EventTimeEdit.allowedRange`).
    func changes(to event: Event, timeRange: ClosedRange<Date>) -> EventChanges {
        var draft = self
        draft.follow(Values(event))
        let time = EventTimeEdit.resolved(picked: draft.picked, original: event.createdAt, in: timeRange)
        return .between(event, text: draft.text, createdAt: time, place: draft.place)
    }
}
