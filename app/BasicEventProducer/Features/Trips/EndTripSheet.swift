import SwiftUI

/// End the active trip: optional summary ("Skip" allowed) → `trip_summary`
/// (only when written) followed by `trip_end` (PRD §4.1). Ending stops location
/// tracking; `TripLifecycle` does the work after the sheet has closed.
struct EndTripSheet: View {
    @Environment(TripManager.self) private var trips
    @Environment(EventStore.self) private var store
    @Environment(EventProducer.self) private var producer
    @Environment(LocationService.self) private var location
    @Environment(LocationStreamEngine.self) private var engine
    @Environment(PrivacyZoneStore.self) private var zoneStore
    @Environment(\.dismiss) private var dismiss

    @State private var summary = ""

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextEditor(text: $summary)
                        .frame(minHeight: 160)
                } header: {
                    Text("Trip summary (optional)")
                } footer: {
                    Text("Sent as a trip_summary event when written; skipping sends only trip_end.")
                }

                Section {
                    Button(role: .destructive, action: { end(withSummary: true) }) {
                        Label("End Trip", systemImage: "flag.pattern.checkered")
                    }
                    Button("Skip summary & end") { end(withSummary: false) }
                } footer: {
                    if engine.isStreaming { Text("Location tracking stops when the trip ends.") }
                }
            }
            .navigationTitle(trips.activeTrip?.name ?? "End Trip")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
            }
            // Started here, the search for a fix is usually over by the tap.
            .task { await lifecycle.warmUp() }
        }
    }

    private var lifecycle: TripLifecycle {
        TripLifecycle(trips: trips, store: store, producer: producer,
                      location: location, engine: engine, zones: zoneStore)
    }

    private func end(withSummary: Bool) {
        lifecycle.end(summary: withSummary ? summary : "")
        dismiss()
    }
}
