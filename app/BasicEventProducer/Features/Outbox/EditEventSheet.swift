import SwiftUI

/// Change an event's text after capture: a note, a caption, a summary or, for
/// `trip_start`, the trip's name.
struct EditEventSheet: View {
    @Environment(EventStore.self) private var store
    @Environment(EventProducer.self) private var producer
    @Environment(\.dismiss) private var dismiss

    let event: Event
    @State private var text: String

    init(event: Event) {
        self.event = event
        _text = State(initialValue: event.text ?? "")
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    if event.type == .tripStart {
                        TextField("Trip name", text: $text)
                    } else {
                        TextEditor(text: $text).frame(minHeight: 160)
                    }
                } footer: {
                    Text(event.mayHaveReachedServer
                         ? "The published page and the AI tools will show the new text. The private archive keeps the original."
                         : "This event has not been sent yet. It goes out with the new text.")
                }
            }
            .navigationTitle(event.type.editTitle)
            .navigationBarTitleDisplayMode(.inline)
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

    private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

    private var canSave: Bool {
        trimmed != event.text ?? "" && !(event.type == .tripStart && trimmed.isEmpty)
    }

    private func save() {
        if store.edit(event, text: trimmed) != nil {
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
