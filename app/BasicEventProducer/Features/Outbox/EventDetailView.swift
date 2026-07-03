import SwiftUI
import UIKit
import MapKit

struct EventDetailView: View {
    @Environment(EventProducer.self) private var producer
    @Bindable var event: Event

    var body: some View {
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
                }
            }

            Section("Event") {
                LabeledContent("Type", value: event.type.label)
                LabeledContent("Status", value: event.status.label)
                LabeledContent("Created", value: event.createdAt.formatted(date: .abbreviated, time: .standard))
                if let sentAt = event.sentAt {
                    LabeledContent("Sent", value: sentAt.formatted(date: .abbreviated, time: .standard))
                }
                if let remote = event.remoteID {
                    LabeledContent("Remote ID", value: remote)
                }
                if let error = event.lastError {
                    LabeledContent("Last error") { Text(error).foregroundStyle(.red) }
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
        }
        .navigationTitle(event.type.label)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button(action: { Task { await producer.send(event) } }) {
                    Label("Send", systemImage: "paperplane")
                }
                .disabled(event.status == .sent || event.status == .sending)
            }
        }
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
    }
}
