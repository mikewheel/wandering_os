import SwiftUI

/// "Bluetooth packet capture" — pair a BLE peripheral, capture its notification
/// byte stream, and send the bytes up.
struct BluetoothCaptureView: View {
    @Environment(EventStore.self) private var store
    @Environment(EventProducer.self) private var producer
    @Environment(\.dismiss) private var dismiss
    @OpenedTrip private var openedTrip

    /// Xcode 27 makes a default value when the screen opens. One set in `init()` is made each time the
    /// Capture tab draws its link here, and iOS asks for Bluetooth access when a service is made.
    @State private var bluetooth = BluetoothService()

    init() {}

    /// A screen whose device is already connected.
    init(bluetooth: BluetoothService) {
        _bluetooth = State(initialValue: bluetooth)
    }

    var body: some View {
        Form {
            Section("Adapter") {
                LabeledContent("State", value: bluetooth.stateDescription)
            }

            if bluetooth.connectedName == nil {
                Section {
                    Toggle("Scan for devices", isOn: scanBinding)
                        .disabled(!bluetooth.isPoweredOn)
                    ForEach(sortedDevices) { device in
                        Button(action: { bluetooth.connect(device.id) }) {
                            HStack {
                                Text(device.name)
                                Spacer()
                                Text("\(device.rssi) dBm").foregroundStyle(.secondary).font(.caption)
                            }
                        }
                    }
                } header: {
                    Text("Devices")
                } footer: {
                    Text("BLE only — classic Bluetooth serial needs MFi hardware.")
                }
            } else {
                Section("Connected") {
                    LabeledContent("Device", value: bluetooth.connectedName ?? "—")
                    LabeledContent("Notifying", value: "\(bluetooth.subscribedCharacteristics.count) characteristic(s)")
                    LabeledContent("Packets", value: "\(bluetooth.packetCount)")
                    LabeledContent("Captured", value: Formatters.byteCount(bluetooth.capturedByteCount))
                    if let hex = bluetooth.lastPacketHex {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Last packet").font(.caption).foregroundStyle(.secondary)
                            Text(hex).font(.system(.caption2, design: .monospaced))
                        }
                    }
                    Button("Disconnect", role: .destructive) { bluetooth.disconnectAndReset() }
                }

                Section {
                    Button(action: send) {
                        Label("Send captured bytes", systemImage: "paperplane")
                    }
                    .disabled(bluetooth.capturedByteCount == 0)
                }
            }

            if let error = bluetooth.lastError {
                Section {
                    Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
                }
            }
        }
        .navigationTitle("Bluetooth")
        .navigationBarTitleDisplayMode(.inline)
        .onDisappear {
            bluetooth.stopScan()
            bluetooth.disconnectAndReset()
        }
    }

    private var sortedDevices: [DiscoveredPeripheral] {
        bluetooth.discovered.sorted { $0.rssi > $1.rssi }
    }

    private var scanBinding: Binding<Bool> {
        Binding(
            get: { bluetooth.isScanning },
            set: { $0 ? bluetooth.startScan() : bluetooth.stopScan() }
        )
    }

    private func send() {
        let data = bluetooth.capturedData()
        do {
            let event = try store.create(
                type: .bluetooth,
                metadata: [
                    "peripheral": .string(bluetooth.connectedName ?? "Unknown"),
                    "packetCount": .int(bluetooth.packetCount),
                    "byteCount": .int(bluetooth.capturedByteCount),
                    "characteristics": .array(bluetooth.subscribedCharacteristics.map { .string($0) }),
                ],
                trip: .capture(openedDuring: openedTrip),
                blob: (data, "application/octet-stream", "bin")
            )
            producer.submit(event)
            bluetooth.resetCapture()
            dismiss()
        } catch {
            bluetooth.lastError = error.localizedDescription
        }
    }
}
