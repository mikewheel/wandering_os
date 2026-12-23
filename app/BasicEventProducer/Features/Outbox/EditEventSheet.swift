import SwiftUI
import CoreLocation

/// Change an event after capture: its text (a note, a caption, a summary or,
/// for `trip_start`, the trip's name), and for the types that can move, its
/// time and place. Save sends one `event_edit` with the fields that changed.
struct EditEventSheet: View {
    @Environment(EventStore.self) private var store
    @Environment(EventProducer.self) private var producer
    @Environment(TripManager.self) private var trips
    @Environment(PrivacyZoneStore.self) private var zoneStore
    @Environment(LocationService.self) private var location
    @Environment(\.dismiss) private var dismiss

    let event: Event
    @State private var text: String
    /// The time on the picker. The event takes `time`, which keeps its seconds.
    @State private var picked: Date
    @State private var place: EventChanges.Place
    /// The end of the time range while the trip is under way.
    @State private var openedAt = Date()

    private enum Destination: Hashable { case placePicker }

    init(event: Event) {
        self.event = event
        _text = State(initialValue: event.text ?? "")
        _picked = State(initialValue: event.createdAt)
        _place = State(initialValue: event.place)
    }

    var body: some View {
        WhileStored([event]) { sheet }
    }

    private var sheet: some View {
        NavigationStack {
            Form {
                if event.type.canEditText { textSection }
                if event.type.canMove {
                    timeSection
                    placeSection
                }
            }
            .navigationTitle(event.type.editTitle)
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(for: Destination.self) { _ in
                PlacePickerView(start: pickerStart, marked: event.coordinate) { place = $0 }
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { save() }.disabled(!canSave)
                }
            }
        }
    }

    // MARK: Sections

    private var textSection: some View {
        Section {
            if event.type == .tripStart {
                TextField("Trip name", text: $text)
            } else {
                TextEditor(text: $text).frame(minHeight: event.type.canMove ? 100 : 160)
            }
        } header: {
            if event.type.canMove { Text("Text") }
        } footer: {
            if !event.type.canMove { Text(outcome) }
        }
    }

    private var timeSection: some View {
        Section {
            DatePicker("Time", selection: $picked, in: timeRange)
                .environment(\.timeZone, EventTimeEdit.zone(offsetMin: event.tzOffsetMin))
        } header: {
            Text("Time")
        } footer: {
            if let note = EventTimeEdit.zoneNote(offsetMin: event.tzOffsetMin, at: event.createdAt) {
                Text(note)
            }
        }
    }

    private var placeSection: some View {
        Section {
            LabeledContent("Place") { placeLabel }
            NavigationLink("Choose on map", value: Destination.placePicker)
            if event.type.canClearPlace, place != .nowhere {
                Button("Remove place", role: .destructive) { place = .nowhere }
            }
        } header: {
            Text("Place")
        } footer: {
            // A footer shows only its first view, so the lines share a stack.
            VStack(alignment: .leading, spacing: 4) {
                if let placeNote {
                    Text(placeNote).foregroundStyle(placeEffect?.allowsPick == false ? Color.red : Color.secondary)
                }
                Text(outcome)
            }
        }
    }

    @ViewBuilder private var placeLabel: some View {
        if case .at(let latitude, let longitude) = place {
            Text(PlaceEdit.shown(latitude: latitude, longitude: longitude))
                .monospacedDigit()
                .accessibilityLabel(PlaceEdit.spoken(latitude: latitude, longitude: longitude))
        } else {
            Text("No place")
        }
    }

    // MARK: State

    private var timeRange: ClosedRange<Date> {
        EventTimeEdit.allowedRange(trip: event.tripId.flatMap(trips.trip(withId:)), now: openedAt)
    }

    private var time: Date {
        EventTimeEdit.resolved(picked: picked, original: event.createdAt, in: timeRange)
    }

    private var changes: EventChanges {
        .between(event, text: text, createdAt: time, place: place)
    }

    /// What the zones do with a new place; nil while the place is unchanged.
    private var placeEffect: PlaceEdit.ZoneEffect? {
        guard case .at(let latitude, let longitude)? = changes.place else { return nil }
        return PlaceEdit.zoneEffect(latitude: latitude, longitude: longitude, filter: zoneStore.filter)
    }

    private var placeNote: String? {
        Self.placeNote(for: changes.place, effect: placeEffect, inTrip: event.tripId != nil, tripMark: tripMark)
    }

    /// The line under the place: where the page puts an event without a
    /// place, or what the zones do with a new one. `place` is nil while the
    /// place is unchanged.
    static func placeNote(for place: EventChanges.Place?, effect: PlaceEdit.ZoneEffect?,
                          inTrip: Bool, tripMark: TripDeletedMark?) -> String? {
        // A deleted trip has no page, so only the reasons a spot cannot be chosen remain.
        if tripMark == .confirmed {
            guard let effect, !effect.allowsPick else { return nil }
            return effect.message
        }
        if case .nowhere? = place { return PlaceEdit.removalNote(inTrip: inTrip) }
        return effect?.message
    }

    private var canSave: Bool {
        !changes.isEmpty && changes.isAllowed(for: event, timeRange: timeRange, zones: zoneStore.filter)
    }

    private var tripMark: TripDeletedMark? { trips.deletedMark(for: event) }

    private var outcome: String {
        Self.outcome(mayHaveReachedServer: event.mayHaveReachedServer, tripMark: tripMark)
    }

    /// Where a saved change goes.
    static func outcome(mayHaveReachedServer: Bool, tripMark: TripDeletedMark?) -> String {
        switch tripMark {
        case .confirmed:
            return "This event's trip was deleted, so the change stays on this phone."
        case .waiting:
            return "This event's trip is being deleted. If the trip comes back, " + (mayHaveReachedServer
                ? "the published page and the AI tools will show the change."
                : "the event goes out with the change.")
        case nil:
            return mayHaveReachedServer
                ? "The published page and the AI tools will show the change. The private archive keeps the original."
                : "This event has not been sent yet. It goes out with the change."
        }
    }

    /// Where the map starts: the place in the sheet or the event's own, else
    /// the place of the event nearest in time, else the phone's last fix.
    private var pickerStart: CLLocationCoordinate2D? {
        place.coordinate ?? event.coordinate ?? store.nearestLocatedEvent(to: event)?.coordinate
            ?? location.latest?.coordinate
    }

    private func save() {
        if store.revise(event, changes, zones: zoneStore.filter) != nil {
            Task { await producer.resendDue() }
        }
        dismiss()
    }
}

extension EventType {
    /// Names the edit action by what the text is for this type.
    var editTitle: String {
        switch self {
        case .note: return "Edit note"
        case .photo, .video, .audio: return "Edit caption"
        case .tripStart: return "Rename trip"
        case .tripSummary: return "Edit summary"
        default: return "Edit text"
        }
    }
}

extension EventChanges.Place {
    var coordinate: CLLocationCoordinate2D? {
        guard case .at(let latitude, let longitude) = self else { return nil }
        return CLLocationCoordinate2D(latitude: latitude, longitude: longitude)
    }
}
