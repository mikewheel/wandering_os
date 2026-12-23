import SwiftUI

/// Start a trip: name pre-filled "<Locality> · <Mon YYYY>" from a reverse-geocoded
/// fix (editable), then emits a canonical `trip_start` event (PRD §4.1).
struct StartTripSheet: View {
    @Environment(AppSettings.self) private var settings
    @Environment(TripManager.self) private var trips
    @Environment(EventStore.self) private var store
    @Environment(EventProducer.self) private var producer
    @Environment(LocationService.self) private var location
    @Environment(\.dismiss) private var dismiss

    @State private var name = TripManager.defaultName(locality: nil)
    @State private var suggestedName = TripManager.defaultName(locality: nil)
    @State private var isSuggesting = true

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Trip name", text: $name)
                } header: {
                    Text("Name")
                } footer: {
                    if isSuggesting {
                        Label("Suggesting a name from your location…", systemImage: "location")
                            .font(.caption)
                    }
                }
            }
            .navigationTitle("Start Trip")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Start", action: start)
                        .disabled(trimmedName.isEmpty)
                }
            }
            .task { await suggestName() }
        }
    }

    private var trimmedName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }

    /// Pre-fill from reverse geocode, but never clobber a user edit.
    private func suggestName() async {
        defer { isSuggesting = false }
        guard let fix = try? await location.currentLocation(),
              let locality = await ReverseGeocoder.locality(for: fix) else { return }
        let suggestion = TripManager.defaultName(locality: locality)
        if name == suggestedName {
            name = suggestion
            suggestedName = suggestion
        }
    }

    private func start() {
        if let event = Self.startTrip(named: trimmedName, settings: settings, trips: trips, store: store) {
            producer.submit(event)
        }
        dismiss()
    }

    /// Starts a trip with the Publish while live switch as it stands and saves
    /// its `trip_start`. Nil when a trip is already active: `startTrip` ends an
    /// active trip, so a second tap while the sheet closes would end the trip
    /// the first one started.
    static func startTrip(named name: String, settings: AppSettings, trips: TripManager,
                          store: EventStore) -> Event? {
        guard !trips.hasActiveTrip else { return nil }
        let trip = trips.startTrip(named: name, publishWhileLive: settings.publishWhileLive)
        // Created after startTrip so the marker itself carries the new tripId.
        return store.create(type: .tripStart, text: trip.name, metadata: metadata(for: trip), trip: .active)
    }

    /// The `trip_start` metadata. A trip started with Publish while live off
    /// carries `publishWhileLive: false`, which asks the server to hold its
    /// page until the trip ends (PRD §9.3). An absent key means publish.
    static func metadata(for trip: TripRecord) -> [String: JSONValue] {
        var metadata: [String: JSONValue] = ["name": .string(trip.name)]
        if trip.publishWhileLive == false { metadata["publishWhileLive"] = .bool(false) }
        return metadata
    }
}
