import SwiftUI

/// "Sensor snapshot" — grab a one-shot reading of the device's motion, barometer,
/// magnetometer and telemetry, then send it.
struct SensorSnapshotView: View {
    @Environment(EventStore.self) private var store
    @Environment(EventProducer.self) private var producer
    @Environment(\.dismiss) private var dismiss
    @OpenedTrip private var openedTrip

    @State private var service = SensorSnapshotService()
    @State private var isCapturing = false
    @State private var snapshot: [String: JSONValue] = [:]

    var body: some View {
        Form {
            Section {
                Button(action: { Task { await capture() } }) {
                    HStack {
                        Label("Capture sensor snapshot", systemImage: "gauge.with.dots.needle.bottom.50percent")
                        Spacer()
                        if isCapturing { ProgressView() }
                    }
                }
                .disabled(isCapturing)
            } footer: {
                Text("Reads motion, barometer, magnetometer, steps and device telemetry.")
            }

            if !snapshot.isEmpty {
                Section("Snapshot") {
                    Text(JSONValue.prettyJSON(snapshot))
                        .font(.system(.caption2, design: .monospaced))
                        .textSelection(.enabled)
                }
            }
        }
        .navigationTitle("Sensors")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button("Send", action: send)
                    .disabled(snapshot.isEmpty || isCapturing)
            }
        }
    }

    private func capture() async {
        isCapturing = true
        defer { isCapturing = false }
        snapshot = await service.capture()
    }

    private func send() {
        let event = store.create(type: .sensorSnapshot, metadata: snapshot,
                                 trip: .capture(openedDuring: openedTrip))
        producer.submit(event)
        dismiss()
    }
}
