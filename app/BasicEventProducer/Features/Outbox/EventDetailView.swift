import SwiftUI
import UIKit
import MapKit

struct EventDetailView: View {
    @Environment(EventStore.self) private var store
    @Environment(EventProducer.self) private var producer
    @Environment(TripManager.self) private var trips
    @Environment(EventStateService.self) private var eventState
    @Bindable var event: Event

    /// The phone could not learn what the event is on the website now.
    @State private var couldNotCheck = false
    @State private var isEditing = false
    @State private var pendingDeletion: PendingDeletion?

    var body: some View {
        WhileStored([event]) { details }
    }

    private var details: some View {
        List {
            if let coordinate = event.coordinate {
                Section {
                    Map(initialPosition: .region(MKCoordinateRegion(
                        center: coordinate, latitudinalMeters: 600, longitudinalMeters: 600
                    ))) {
                        Marker(event.type.label, systemImage: event.type.systemImage,
                               coordinate: coordinate)
                    }
                    .frame(height: 240)
                    .listRowInsets(EdgeInsets())
                    // A new place after an edit starts a new map around it.
                    .id(coordinate.id)
                }
            }

            Section {
                LabeledContent("Type", value: event.type.label)
                if let target = event.revisionSummary {
                    LabeledContent(event.type == .tripDelete ? "Trip" : "Changes", value: target)
                }
                LabeledContent("Status", value: event.status.label)
                LabeledContent("Created", value: event.createdAt.formatted(date: .abbreviated, time: .standard))
                if let sentAt = event.sentAt {
                    LabeledContent("Sent", value: sentAt.formatted(date: .abbreviated, time: .standard))
                }
                EventIDRow(event: event)
                if let remote = event.remoteID {
                    LabeledContent("Remote ID", value: remote)
                }
                if let error = event.lastError {
                    LabeledContent("Last error") { Text(error).foregroundStyle(.red) }
                }
            } header: {
                Text("Event")
            } footer: {
                if let deletion = event.tripDeletionState {
                    Text(deletion.explanation)
                } else if let tripMark {
                    Text(tripMark.eventNote)
                } else if event.isRejected, event.lastError == EventProducer.uploadCancelledMessage {
                    Text("The upload was cancelled and does not restart by itself. Tap Send to send the event again.")
                } else if event.isRejected {
                    Text("The server refused this event, so it is not resent automatically. Tap Send to try again.")
                } else if event.deletedOnWebsite {
                    Text("This event was deleted on the website, so it can't be edited. The copy on this phone stays until you delete it.")
                } else if couldNotCheck {
                    Text("Could not check for changes made on the website.")
                }
            }

            if let text = event.text, !text.isEmpty {
                Section("Text") {
                    Text(text).textSelection(.enabled)
                }
            }

            if event.hasBlob {
                Section("Attachment") { attachment }
            }

            if !event.metadata.isEmpty {
                Section {
                    DisclosureGroup("Raw metadata") {
                        Text(event.metadataPretty)
                            .font(.system(.caption, design: .monospaced))
                            .textSelection(.enabled)
                    }
                }
            }

            Section {
                if producer.canCancelUpload(event) {
                    Button { producer.cancelUpload(event) } label: {
                        Label("Cancel upload", systemImage: "xmark.circle")
                    }
                }
                if event.type.canEditText || event.type.canMove {
                    Button { isEditing = true } label: {
                        Label(event.type.editTitle, systemImage: "pencil")
                            // A list draws a button that is off in the text color, with a tinted icon.
                            .opacity(event.deletedOnWebsite ? 0.4 : 1)
                    }
                    .disabled(event.deletedOnWebsite)
                }
                if event.tripDeletionState != .accepted {
                    Button(role: .destructive) {
                        pendingDeletion = PendingDeletion([event], tripMark: tripMark)
                    } label: {
                        Label(deleteLabel, systemImage: "trash")
                    }
                }
            }
        }
        // Asks when the screen opens, and again once the server has accepted
        // an edit of the event.
        .task(id: store.acceptedEdits[event.id]) { couldNotCheck = await !eventState.check(event) }
        .sheet(isPresented: $isEditing) { EditEventSheet(event: event) }
        .deleteConfirmation($pendingDeletion)
        .navigationTitle(event.type.label)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button(action: { Task { await producer.send(event) } }) {
                    Label("Send", systemImage: "paperplane")
                }
                .disabled(event.status == .sent || event.status == .sending || tripMark != nil
                    || event.tripDeletionState == .refused)
            }
        }
    }

    private var tripMark: TripDeletedMark? { trips.deletedMark(for: event) }

    private var deleteLabel: String {
        if event.type == .tripDelete { return "Discard deletion" }
        return event.type.isRevision && tripMark != .confirmed ? "Discard change" : "Delete"
    }

    @ViewBuilder private var attachment: some View {
        if event.isImage,
           let filename = event.blobFilename,
           let image = UIImage(contentsOfFile: BlobStore.shared.url(for: filename).path) {
            Image(uiImage: image)
                .resizable()
                .scaledToFit()
                .frame(maxWidth: .infinity, maxHeight: 320)
        }
        LabeledContent("Type", value: event.blobMIMEType ?? "binary")
        LabeledContent("Size", value: Formatters.byteCount(event.blobByteCount))
        if let progress = producer.uploadProgress[event.id] {
            VStack(alignment: .leading, spacing: 6) {
                Text(progress.label)
                ProgressView(value: progress.fraction)
            }
        }
    }
}

/// The event's id as the server's logs carry it, selectable so it can be
/// copied into a log search.
struct EventIDRow: View {
    let event: Event

    var value: String { event.wireID }

    var body: some View {
        LabeledContent("Event ID") {
            Text(value)
                .font(.footnote.monospaced())
                .textSelection(.enabled)
        }
    }
}
