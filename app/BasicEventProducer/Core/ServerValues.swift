import Foundation
import SwiftData

/// The text, time and place the server has for an event, as far as this phone
/// knows. An event keeps them while an edit of it is unsent or the answer to a
/// request can change them, and shows them with the edits that are still on
/// their way on top. When the server refuses an edit, or the owner discards
/// one, the event goes back to them. A refused edit stays on an event that the
/// server has not confirmed, because that event goes out again as it shows.
/// Such an event also keeps them once an edit of it is accepted, because the
/// server puts that edit on top of the copy it gets later.
struct ServerValues: Codable, Equatable {
    /// One value, and when the accepted edit that set it was made. The server
    /// merges each field on its own and keeps the newest edit of it, whatever
    /// the order in which the edits arrive.
    struct Field<Value: Codable & Equatable>: Codable, Equatable {
        var value: Value
        var editedAt: Date?

        mutating func take(_ newValue: Value, editedAt made: Date) {
            if let editedAt, editedAt > made { return }
            value = newValue
            editedAt = made
        }
    }

    var text: Field<String?>
    var createdAt: Field<Date>
    /// The metadata entries of the event's fix (`PlaceEdit.fixKeys`), which
    /// hold its place.
    var fix: Field<[String: JSONValue]>

    /// Whether an accepted edit set one of them.
    var holdAnAcceptedEdit: Bool { text.editedAt != nil || createdAt.editedAt != nil || fix.editedAt != nil }

    /// Adds an edit made on this phone.
    mutating func take(_ edit: EventEdit) {
        if let newText = edit.changes.text { text.take(newText, editedAt: edit.madeAt) }
        if let newTime = edit.changes.createdAt { createdAt.take(newTime, editedAt: edit.madeAt) }
        if let place = edit.changes.place { fix.take(PlaceEdit.metadata([:], movedTo: place), editedAt: edit.madeAt) }
    }

    /// Takes the server's answer. A value that is the same on the wire stays as
    /// the phone has it, with the digits of its time and the readings of its
    /// fix, and so does a place the server cannot tell.
    mutating func take(_ answer: OwnerEvent) {
        if answer.text ?? "" != text.value ?? "" { text.value = answer.text }
        if Formatters.iso(answer.createdAt) != Formatters.iso(createdAt.value) { createdAt.value = answer.createdAt }
        if let place = answer.place, place.snapped != EventChanges.Place(metadata: fix.value).snapped {
            fix.value = PlaceEdit.metadata([:], movedTo: place)
        }
    }

    /// The event's text, time and metadata with these values in them, as far
    /// as its type lets an edit change them. A time that is the same on the
    /// wire stays as the event has it.
    func applied(to event: Event) -> (text: String?, createdAt: Date, metadata: [String: JSONValue]) {
        var (text, createdAt, metadata) = (event.text, event.createdAt, event.metadata)
        let newText = self.text.value ?? ""
        if event.type.canEditText, newText != text ?? "" {
            text = newText.isEmpty ? nil : newText
            metadata.merge(event.type.metadata(derivedFrom: newText)) { _, new in new }
        }
        if event.type.canMove {
            if Formatters.iso(self.createdAt.value) != Formatters.iso(createdAt) { createdAt = self.createdAt.value }
            metadata = metadata.filter { !PlaceEdit.fixKeys.contains($0.key) }.merging(fix.value) { _, new in new }
        }
        return (text, createdAt, metadata)
    }
}

extension ServerValues {
    /// The event's own values, as they are before its first unsent edit.
    init(_ event: Event) {
        self.init(text: Field(value: event.text), createdAt: Field(value: event.createdAt),
                  fix: Field(value: event.metadata.filter { PlaceEdit.fixKeys.contains($0.key) }))
    }
}

/// An `event_edit` on this phone, by value: the owner can discard it while it
/// is on its way, and an event removed from the phone cannot be read.
struct EventEdit {
    let targetID: UUID
    let tripID: UUID?
    let madeAt: Date
    let changes: EventChanges
    /// Neither accepted nor refused: the edit is on its way, or will be.
    let isWaiting: Bool

    /// Nil for any other type of event.
    init?(_ event: Event) {
        guard event.type == .eventEdit, case .string(let target)? = event.metadata["targetEventId"],
              let targetID = UUID(uuidString: target) else { return nil }
        self.targetID = targetID
        tripID = event.tripId
        madeAt = event.createdAt
        changes = EventChanges(edit: event)
        isWaiting = event.status != .sent && !event.isRejected
    }
}

extension Event {
    /// The event that this `event_edit` changes, if it is on this phone.
    var editedEvent: Event? {
        guard let id = EventEdit(self)?.targetID else { return nil }
        var target = FetchDescriptor<Event>(predicate: #Predicate { $0.id == id })
        target.fetchLimit = 1
        return (try? modelContext?.fetch(target))?.first
    }

    /// Nil when the server has the event's own values, as far as this phone
    /// knows.
    var serverValues: ServerValues? {
        get { serverValuesJSON.flatMap { try? JSONDecoder().decode(ServerValues.self, from: Data($0.utf8)) } }
        set {
            serverValuesJSON = newValue.flatMap { try? JSONEncoder().encode($0) }
                .map { String(decoding: $0, as: UTF8.self) }
        }
    }
}

extension EventStore {
    /// What the server has for the event now. The edits still on their way go
    /// on top. A deleted event keeps the text, time and place it shows.
    func serverAnswered(_ answer: OwnerEvent, about event: Event) {
        if answer.deleted {
            event.deletedOnWebsite = true
            event.serverValues = nil
            // Before the save: if the app stops in between, the event's screen asks again.
            onDeletedOnWebsite?(event.id)
            save()
        } else {
            update(event) { $0.take(answer) }
        }
    }

    /// The name the server has for a trip now. A rename still on its way stays
    /// on top. Once the trip's `trip_start` has left the phone, a waiting edit
    /// of the text of an event this phone no longer has can be that rename.
    func serverAnswered(name: String, ofTrip tripId: UUID) {
        guard !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        if let start = tripStart(of: tripId) {
            update(start) { $0.text.value = name }
        } else if !unsentEdits().contains(where: {
            $0.tripID == tripId && $0.isWaiting && $0.changes.text != nil && event(withId: $0.targetID) == nil
        }) {
            trips.renameTrip(tripId, to: name)
        }
    }

    /// How many renames of the trip the server has accepted since launch, as
    /// far as its `trip_start` is on this phone (`acceptedEdits`).
    func acceptedRenames(of tripId: UUID) -> Int {
        tripStart(of: tripId).flatMap { acceptedEdits[$0.id] } ?? 0
    }

    /// Changes what the server has for an event, and then what the event shows.
    private func update(_ event: Event, _ change: (inout ServerValues) -> Void) {
        guard serverMayHave(event) else { return }
        var values = event.serverValues ?? ServerValues(event)
        change(&values)
        event.serverValues = values
        showServerValues(of: [event.id])
        save()
    }

    private func tripStart(of id: UUID) -> Event? {
        let (type, tripId) = (EventType.tripStart.rawValue, Optional(id))
        let starts = FetchDescriptor<Event>(predicate: #Predicate { $0.typeRaw == type && $0.tripId == tripId })
        return (try? context.fetch(starts))?.first(where: \.isStored)
    }

    /// A request with these events, or with edits of them, leaves the phone.
    func requestLeft(about eventIDs: Set<UUID>) {
        for id in eventIDs { requestsInFlight[id, default: 0] += 1 }
    }

    /// The request has its answer, or will get none. An event that no other
    /// request and no unsent edit is about then drops its stored values.
    func requestAnswered(about eventIDs: Set<UUID>) {
        for id in eventIDs {
            requestsInFlight[id, default: 1] -= 1
            if requestsInFlight[id] == 0 { requestsInFlight[id] = nil }
        }
        let settled = eventIDs.filter { requestsInFlight[$0] == nil }.compactMap(event(withId:))
            .filter { $0.serverValuesJSON != nil }
        guard !settled.isEmpty else { return }
        let edited = Set(unsentEdits().map(\.targetID))
        for event in settled where !edited.contains(event.id) { dropServerValues(of: event) }
        save()
    }

    /// The server had no copy of the event and has stored it as the request
    /// carried it, with the changes of its unsent edits. An edit it has
    /// accepted stays on top. The caller shows the values and saves.
    func serverStored(_ event: Event, as carried: ServerValues) {
        guard event.isStored, var values = event.serverValues else { return }
        if values.text.editedAt == nil { values.text = carried.text }
        if values.createdAt.editedAt == nil { values.createdAt = carried.createdAt }
        if values.fix.editedAt == nil { values.fix = carried.fix }
        event.serverValues = values
    }

    /// The server has accepted these edits. The caller saves this together with
    /// the edits' own change, so a relaunch finds both or neither.
    func serverAccepted(_ edits: [EventEdit]) {
        for edit in edits {
            acceptedEdits[edit.targetID, default: 0] += 1
            guard let event = event(withId: edit.targetID), serverMayHave(event) else { continue }
            var values = event.serverValues ?? ServerValues(event)
            values.take(edit)
            event.serverValues = values
        }
        showServerValues(of: Set(edits.map(\.targetID)))
    }

    /// Shows each of these events as the server has it, with the edits still
    /// on their way on top. An event the server no longer has keeps what it
    /// shows, because this phone holds the only copy. One it has not confirmed
    /// keeps its refused edits too, because it goes out again as it shows and
    /// the owner may have taken out a place. The caller saves.
    func showServerValues(of eventIDs: Set<UUID>) {
        guard !eventIDs.isEmpty else { return }
        let unsent = unsentEdits()
        for id in eventIDs {
            guard let event = event(withId: id), serverMayHave(event), var values = event.serverValues else { continue }
            let edits = unsent.filter { $0.targetID == id }
            for edit in edits where edit.isWaiting || event.status != .sent { values.take(edit) }
            let shown = values.applied(to: event)
            if shown.text != event.text { event.text = shown.text }
            if shown.createdAt != event.createdAt { event.createdAt = shown.createdAt }
            if shown.metadata != event.metadata { event.metadata = shown.metadata }
            if edits.isEmpty, requestsInFlight[id] == nil { dropServerValues(of: event) }
            if event.type == .tripStart, let tripId = event.tripId, let name = event.text, trips.name(for: tripId) != name {
                trips.renameTrip(tripId, to: name)
            }
        }
    }

    /// The event has no unsent edit, and no request about it is on its way.
    private func dropServerValues(of event: Event) {
        if event.status != .sent, event.serverValues?.holdAnAcceptedEdit == true { return }
        event.serverValues = nil
    }

    /// Shows every waiting edit on its event. A refused edit is off a confirmed
    /// event, and waits again when a new attempt ends without an answer. The
    /// caller saves.
    func showWaitingEdits() {
        showServerValues(of: Set(unsentEdits().map(\.targetID)))
    }

    /// Edits the server has not accepted, the oldest first.
    private func unsentEdits() -> [EventEdit] {
        let edit = EventType.eventEdit.rawValue
        let sent = EventStatus.sent.rawValue
        let descriptor = FetchDescriptor<Event>(predicate: #Predicate { $0.typeRaw == edit && $0.statusRaw != sent },
                                                sortBy: [SortDescriptor(\.createdAt)])
        // The changes behind this call are not saved yet, and the predicate can miss them.
        return ((try? context.fetch(descriptor)) ?? []).filter { $0.isStored && $0.status != .sent }
            .compactMap(EventEdit.init)
    }
}
