import SwiftUI
import CoreLocation

/// "Send a single location point" and "Start location tracking" workflows.
struct LocationCaptureView: View {
    @Environment(EventStore.self) private var store
    @Environment(EventProducer.self) private var producer
    @Environment(AppSettings.self) private var settings
    @Environment(LocationService.self) private var location

    @State private var isCapturing = false

    var body: some View {
        Form {
            Section {
                Button(action: { Task { await captureSingle() } }) {
                    HStack {
                        Label("Capture location now", systemImage: "location.fill")
                        Spacer()
                        if isCapturing { ProgressView() }
                    }
                }
                .disabled(isCapturing)
            } header: {
                Text("Single point")
            } footer: {
                Text("Grabs one timestamped GPS fix and sends it.")
            }

            Section {
                Toggle(isOn: streamingBinding) {
                    Label("Track location", systemImage: "location.north.line.fill")
                }
            } header: {
                Text("Continuous tracking")
            } footer: {
                Text("Streams a point every \(Int(settings.streamingInterval))s until switched off. \(location.sessionSampleCount) point\(location.sessionSampleCount == 1 ? "" : "s") captured this session.")
            }

            if let latest = location.latest {
                Section("Latest fix") {
                    LabeledContent("Latitude", value: String(format: "%.6f", latest.coordinate.latitude))
                    LabeledContent("Longitude", value: String(format: "%.6f", latest.coordinate.longitude))
                    LabeledContent("Accuracy", value: String(format: "±%.0f m", latest.horizontalAccuracy))
                    LabeledContent("Altitude", value: String(format: "%.0f m", latest.altitude))
                }
            }

            if let error = location.lastError {
                Section {
                    Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
                }
            }
        }
        .navigationTitle("Location")
        .navigationBarTitleDisplayMode(.inline)
    }

    private var streamingBinding: Binding<Bool> {
        Binding(
            get: { location.isStreaming },
            set: { shouldStream in
                if shouldStream { startStreaming() } else { location.stopStreaming() }
            }
        )
    }

    private func captureSingle() async {
        isCapturing = true
        defer { isCapturing = false }
        do {
            let fix = try await location.currentLocation()
            let event = store.create(type: .location, metadata: LocationService.metadata(for: fix))
            await producer.trySend(event)
        } catch {
            location.lastError = error.localizedDescription
        }
    }

    private func startStreaming() {
        location.startStreaming(interval: settings.streamingInterval) { fix in
            let event = store.create(type: .locationStream, metadata: LocationService.metadata(for: fix))
            Task { await producer.trySend(event) }
        }
    }
}
