import SwiftUI

/// Home screen: a menu of capture modalities. Each feature adds its own row/section.
struct CaptureHomeView: View {
    var microphone = Microphone.phone
    var memos = UnsentMemos.shared
    @State private var hasUnsentMemo = false

    var body: some View {
        NavigationStack {
            List {
                TripStatusSection()

                // BEGIN capture-rows  (feature branches insert their sections here)
                Section("Text") {
                    NavigationLink { NoteComposerView() } label: {
                        CaptureRow(type: .note, subtitle: "Longer-form text note")
                    }
                }

                Section("Location") {
                    NavigationLink { LocationCaptureView() } label: {
                        CaptureRow(type: .location, subtitle: "Single point or continuous tracking")
                    }
                }

                Section("Media") {
                    NavigationLink { MediaCaptureView() } label: {
                        CaptureRow(type: .photo, subtitle: "Photo or video + caption")
                    }
                }

                Section("Audio") {
                    NavigationLink {
                        // The list does not appear again when this screen closes.
                        AudioCaptureView(recorder: AudioRecorder(microphone: microphone, memos: memos))
                            .onDisappear(perform: lookForMemo)
                    } label: {
                        CaptureRow(type: .audio, subtitle: hasUnsentMemo ? "A memo has not been sent"
                                                                         : "Voice memo + optional transcript")
                    }
                }

                Section("Devices") {
                    NavigationLink { BluetoothCaptureView() } label: {
                        CaptureRow(type: .bluetooth, subtitle: "Capture a BLE byte stream")
                    }
                }

                Section("Sensors") {
                    NavigationLink { SensorSnapshotView() } label: {
                        CaptureRow(type: .sensorSnapshot, subtitle: "Motion, barometer, magnetometer, steps")
                    }
                }

                Section("Intelligence") {
                    NavigationLink { LLMChatView() } label: {
                        CaptureRow(type: .llm, subtitle: "Prompt the on-device model, push call + response")
                    }
                }
                // END capture-rows

                Section {
                    EndpointStatusView()
                }
            }
            .navigationTitle("Capture")
            .onAppear(perform: lookForMemo)
        }
    }

    private func lookForMemo() { hasUnsentMemo = memos.last?.duration != nil }
}

/// A standard row for a capture modality.
struct CaptureRow: View {
    let type: EventType
    let subtitle: String

    var body: some View {
        Label {
            VStack(alignment: .leading, spacing: 2) {
                Text(type.label)
                Text(subtitle).font(.caption).foregroundStyle(.secondary)
            }
        } icon: {
            Image(systemName: type.systemImage)
                .foregroundStyle(.tint)
        }
    }
}

/// Small banner telling the user where captures currently go.
struct EndpointStatusView: View {
    @Environment(AppSettings.self) private var settings

    var body: some View {
        if let url = settings.produceURL {
            Label {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Pushing to endpoint").font(.caption).bold()
                    Text(url.absoluteString).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                }
            } icon: { Image(systemName: "antenna.radiowaves.left.and.right").foregroundStyle(.green) }
        } else {
            Label {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Storing locally").font(.caption).bold()
                    Text("No endpoint set — captures stay in the Outbox.").font(.caption2).foregroundStyle(.secondary)
                }
            } icon: { Image(systemName: "internaldrive").foregroundStyle(.orange) }
        }
    }
}
