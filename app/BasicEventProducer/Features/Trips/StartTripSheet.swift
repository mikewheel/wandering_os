import SwiftUI

/// Start a trip: name pre-filled "<Locality> · <Mon YYYY>" from a reverse-geocoded
/// fix (editable), then emits a canonical `trip_start` event (PRD §4.1).
struct StartTripSheet: View {
    @Environment(TripManager.self) private var trips
    @Environment(EventStore.self) private var store
    @Environment(EventProducer.self) private var producer
    @Environment(LocationService.self) private var location
    @Environment(\.dismiss) private var dismiss

    @State private var name = TripManager.defaultName(locality: nil)
    @State private var suggestedName = TripManager.defaultName(locality: nil)
    @State private var isSuggesting = true
    @State private var isStarting = false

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
                    Button(action: { Task { await start() } }) {
                        if isStarting { ProgressView() } else { Text("Start") }
                    }
                    .disabled(trimmedName.isEmpty || isStarting)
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

    private func start() async {
        isStarting = true
        defer { isStarting = false }
        let trip = trips.startTrip(named: trimmedName)
        // Created after startTrip so the marker itself carries the new tripId.
        let event = store.create(type: .tripStart, text: trip.name,
                                 metadata: ["name": .string(trip.name)])
        await producer.trySend(event)
        dismiss()
    }
}
