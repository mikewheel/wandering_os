import SwiftUI

/// "Send an audio recording" — record a voice memo of up to 30 minutes,
/// optionally transcribe it on-device, and send it all at once.
struct AudioCaptureView: View {
    @Environment(EventStore.self) private var store
    @Environment(EventProducer.self) private var producer
    @Environment(LocationService.self) private var location
    @Environment(LocationStreamEngine.self) private var engine
    @Environment(PrivacyZoneStore.self) private var zoneStore
    @Environment(\.dismiss) private var dismiss
    @OpenedTrip private var openedTrip

    @State private var recorder = AudioRecorder()
    @State private var caption = ""
    @State private var includeLocation = true
    @State private var transcript = ""
    @State private var isTranscribing = false
    @State private var isSending = false
    @State private var asksToReplace = false

    init() {}

    /// A screen that holds a recording already made.
    init(recorder: AudioRecorder) {
        _recorder = State(initialValue: recorder)
    }

    var body: some View {
        Form {
            Section("Recorder") {
                Button(action: { Task { await toggleRecording() } }) {
                    HStack {
                        Label(recorder.isRecording ? "Stop" : "Record",
                              systemImage: recorder.isRecording ? "stop.circle.fill" : "record.circle")
                            .foregroundStyle(recorder.isRecording ? .red : .accentColor)
                        Spacer()
                        Text(AudioRecorder.clockWithLimit(recorder.isRecording ? recorder.elapsed
                                                                               : recorder.recordedDuration))
                            .monospacedDigit()
                            .foregroundStyle(.secondary)
                    }
                }
                // A recording can end by itself, and its button is "Record" from then on.
                .confirmationDialog("Replace the memo of \(AudioRecorder.clock(recorder.recordedDuration))?",
                                    isPresented: $asksToReplace, titleVisibility: .visible) {
                    Button("Record a new one", role: .destructive) { Task { await record() } }
                } message: {
                    Text("It has not been sent.")
                }
                if recorder.recordedURL != nil && !recorder.isRecording {
                    Label(recorder.summary, systemImage: "checkmark.circle")
                        .foregroundStyle(.green)
                        .font(.caption)
                }
            }

            if recorder.recordedURL != nil {
                Section("Transcript (on-device)") {
                    if Transcriber.isOnDeviceAvailable {
                        Button(action: { Task { await runTranscription() } }) {
                            if isTranscribing {
                                HStack { ProgressView(); Text("Transcribing…") }
                            } else {
                                Label("Transcribe on device", systemImage: "text.viewfinder")
                            }
                        }
                        .disabled(isTranscribing)
                    } else {
                        Text("On-device transcription isn't available for this device/locale.")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    if !transcript.isEmpty {
                        Text(transcript).textSelection(.enabled)
                    }
                }
            }

            Section("Caption / notes") {
                TextField("Optional caption", text: $caption, axis: .vertical).lineLimit(1...4)
            }

            IncludeLocationSection(isOn: $includeLocation)

            if let error = recorder.lastError {
                Section {
                    Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
                }
            }
        }
        // The screen closes once the memo is sent, and a recording begun
        // meanwhile would be lost with it.
        .disabled(isSending)
        .navigationTitle("Audio")
        .navigationBarTitleDisplayMode(.inline)
        // A recording is lost with its screen, so it is stopped first. A tap
        // on the Capture tab would close the screen as well.
        .navigationBarBackButtonHidden(recorder.isRecording)
        .toolbarVisibility(recorder.isRecording ? .hidden : .automatic, for: .tabBar)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button(action: { Task { await send() } }) {
                    if isSending { ProgressView() } else { Text("Send") }
                }
                .disabled(recorder.recordedURL == nil || recorder.isRecording || isSending)
            }
        }
    }

    private func toggleRecording() async {
        if recorder.isRecording {
            recorder.stop()
        } else if recorder.recordedURL != nil {
            asksToReplace = true
        } else {
            await record()
        }
    }

    private func record() async {
        await recorder.start()
        if recorder.isRecording { transcript = "" }
    }

    private func runTranscription() async {
        guard let url = recorder.recordedURL else { return }
        isTranscribing = true
        defer { isTranscribing = false }
        do {
            let words = try await Transcriber.transcribe(url: url)
            // The next recording can have begun meanwhile.
            if recorder.recordedURL == url { transcript = words }
        } catch {
            recorder.lastError = error.localizedDescription
        }
    }

    private func send() async {
        guard let url = recorder.recordedURL else { return }
        isSending = true
        defer { isSending = false }

        let text = caption.trimmingCharacters(in: .whitespacesAndNewlines)
        var metadata: [String: JSONValue] = ["durationSeconds": .double(recorder.recordedDuration)]
        if !transcript.isEmpty { metadata["transcript"] = .string(transcript) }
        if includeLocation,
           let geotag = await CaptureGeotagger.metadata(location: location, engine: engine, zones: zoneStore) {
            metadata = CaptureLocationPolicy.merged(formMetadata: metadata, locationMetadata: geotag)
        }

        let event = store.create(
            type: .audio,
            fileURL: url,
            mimeType: "audio/mp4",
            text: text.isEmpty ? nil : text,
            metadata: metadata,
            trip: .capture(openedDuring: openedTrip)
        )
        producer.submit(event)
        dismiss()
    }
}
