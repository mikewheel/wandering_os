import SwiftUI

/// End the active trip: optional summary ("Skip" allowed) → `trip_summary`
/// (only when written) followed by `trip_end` (PRD §4.1).
struct EndTripSheet: View {
    @Environment(TripManager.self) private var trips
    @Environment(EventStore.self) private var store
    @Environment(EventProducer.self) private var producer
    @Environment(LocationService.self) private var location
    @Environment(LocationStreamEngine.self) private var engine
    @Environment(PrivacyZoneStore.self) private var zoneStore
    @Environment(\.dismiss) private var dismiss

    @State private var summary = ""
    @State private var isEnding = false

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
                    Button(role: .destructive, action: { Task { await end(withSummary: true) } }) {
                        HStack {
                            Label("End Trip", systemImage: "flag.pattern.checkered")
                            Spacer()
                            if isEnding { ProgressView() }
                        }
                    }
                    .disabled(isEnding)
                    Button("Skip summary & end") { Task { await end(withSummary: false) } }
                        .disabled(isEnding)
                }
            }
            .navigationTitle(trips.activeTrip?.name ?? "End Trip")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
            }
        }
    }

    private func end(withSummary: Bool) async {
        guard trips.hasActiveTrip else { dismiss(); return }
        isEnding = true
        defer { isEnding = false }

        // Markers are created while the trip is still active so they carry its tripId.
        // Trip-lifecycle markers must be delivery-reliable: use `send` (the force
        // path) so they attempt delivery even when auto-send is off, rather than
        // silently sitting in the outbox. A stuck-pending trip_end is what keeps the
        // published page showing "· live now" forever (the web-side ceiling is the
        // backstop for when delivery still fails).
        let text = summary.trimmingCharacters(in: .whitespacesAndNewlines)
        if withSummary, !text.isEmpty {
            let summaryEvent = store.create(type: .tripSummary, text: text)
            await producer.send(summaryEvent)
        }
        let endEvent = store.createTripMarker(
            .tripEnd, latestFix: CaptureGeotagger.latestFix(location: location, engine: engine),
            filter: zoneStore.filter)
        trips.endTrip()
        await producer.send(endEvent)
        dismiss()
    }
}
