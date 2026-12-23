import SwiftUI

/// "Send a note" — longer-form text, not as length-constrained as a tweet.
struct NoteComposerView: View {
    @Environment(EventStore.self) private var store
    @Environment(EventProducer.self) private var producer
    @Environment(LocationService.self) private var location
    @Environment(LocationStreamEngine.self) private var engine
    @Environment(PrivacyZoneStore.self) private var zoneStore
    @Environment(\.dismiss) private var dismiss
    @OpenedTrip private var openedTrip

    @State private var text = ""
    @State private var includeLocation = true
    @State private var isBusy = false

    var body: some View {
        Form {
            Section {
                TextEditor(text: $text)
                    .frame(minHeight: 240)
                    .font(.body)
            } header: {
                Text("Note")
            } footer: {
                Text("\(trimmed.count) characters • \(paragraphCount) paragraph\(paragraphCount == 1 ? "" : "s")")
            }

            IncludeLocationSection(isOn: $includeLocation)
        }
        .navigationTitle("New Note")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button(action: { Task { await save() } }) {
                    if isBusy { ProgressView() } else { Text("Send") }
                }
                .disabled(trimmed.isEmpty || isBusy)
            }
        }
    }

    private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

    private var paragraphCount: Int { NoteMetrics.paragraphCount(of: trimmed) }

    private func save() async {
        isBusy = true
        var metadata = NoteMetrics.metadata(for: trimmed)
        if includeLocation,
           let geotag = await CaptureGeotagger.metadata(location: location, engine: engine, zones: zoneStore) {
            metadata = CaptureLocationPolicy.merged(formMetadata: metadata, locationMetadata: geotag)
        }
        let event = store.create(type: .note, text: trimmed, metadata: metadata,
                                 trip: .capture(openedDuring: openedTrip))
        producer.submit(event)
        isBusy = false
        dismiss()
    }
}
