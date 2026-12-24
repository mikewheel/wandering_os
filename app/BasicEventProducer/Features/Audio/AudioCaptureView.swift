import SwiftUI

/// "Send an audio recording" — record a voice memo of up to 30 minutes,
/// optionally transcribe it on-device, and send it all at once. A memo that was
/// not sent is offered on the next visit, with the time, place and trip of its
/// recording (`LibraryCapturePlan`).
struct AudioCaptureView: View {
    @Environment(EventStore.self) private var store
    @Environment(EventProducer.self) private var producer
    @Environment(LocationService.self) private var location
    @Environment(LocationStreamEngine.self) private var engine
    @Environment(PrivacyZoneStore.self) private var zoneStore
    @Environment(TripManager.self) private var trips
    @Environment(\.dismiss) private var dismiss
    @OpenedTrip private var openedTrip

    @State private var recorder: AudioRecorder
    @State private var isOpen = false
    @State private var isStarting = false
    @State private var caption = ""
    @State private var includeLocation = true
    @State private var transcript = ""
    @State private var isTranscribing = false
    @State private var isSending = false
    @State private var asksToReplace = false
    @State private var asksToDiscard = false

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
                    Button("Discard", systemImage: "trash", role: .destructive) { asksToDiscard = true }
                        .confirmationDialog("Discard the memo of \(AudioRecorder.clock(recorder.recordedDuration))?",
                                            isPresented: $asksToDiscard, titleVisibility: .visible) {
                            Button("Discard", role: .destructive, action: discard)
                        } message: {
                            Text("It has not been sent.")
                        }
                }
            }

            if let error = recorder.lastError {
                Section {
                    Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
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

            if let plan { LibraryCaptureSection(plan: plan) }

            Section("Caption / notes") {
                TextField("Optional caption", text: $caption, axis: .vertical).lineLimit(1...4)
            }

            if recorder.origin == nil {
                IncludeLocationSection(isOn: $includeLocation)
            } else if recorder.origin?.place != nil {
                IncludeLocationSection(isOn: $includeLocation, footer: "Attaches the place of the recording.")
            }
        }
        // The screen closes once the memo is sent, and a recording begun
        // meanwhile would go on unseen.
        .disabled(isSending)
        .onChange(of: includeLocation) { recorder.keepPlace(includeLocation) }
        .navigationTitle("Audio")
        .navigationBarTitleDisplayMode(.inline)
        // A tap on the Capture tab closes the screen as the back button does.
        .navigationBarBackButtonHidden(isBusy)
        .toolbarVisibility(isBusy ? .hidden : .automatic, for: .tabBar)
        // Another tab in between is no new visit.
        .onAppear {
            if !isOpen { recorder.restore() }
            isOpen = true
        }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button(action: { Task { await send() } }) {
                    if isSending { ProgressView() } else { Text("Send") }
                }
                .disabled(recorder.recordedURL == nil || isBusy)
            }
        }
    }

    /// The screen has to stay. Without it a recording would go on unseen, and a
    /// memo on its way out would be offered again on the next visit.
    private var isBusy: Bool { isStarting || recorder.isRecording || isSending }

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
        isStarting = true
        defer { isStarting = false }
        await recorder.start(at: CaptureGeotagger.placeInHand(location: location, engine: engine, zones: zoneStore))
        recorder.keepPlace(includeLocation)
        if recorder.isRecording { transcript = "" }
    }

    private func discard() {
        recorder.discard()
        transcript = ""
    }

    /// What a memo from an earlier visit will be saved with.
    private var plan: LibraryCapturePlan? {
        recorder.origin.map {
            LibraryCapturePlan(origin: $0, item: .memo, includeLocation: includeLocation,
                               filter: zoneStore.filter, trips: trips, openedDuring: openedTrip)
        }
    }

    private func runTranscription() async {
        guard let url = recorder.recordedURL else { return }
        isTranscribing = true
        defer { isTranscribing = false }
        do {
            let words = try await Transcriber.transcribe(url: url)
            // The next recording can have begun meanwhile, or the memo is gone.
            if recorder.recordedURL == url { transcript = words }
        } catch {
            if recorder.recordedURL == url { recorder.lastError = error.localizedDescription }
        }
    }

    private func send() async {
        guard let url = recorder.recordedURL else { return }
        isSending = true
        defer { isSending = false }
        recorder.lastError = nil

        let text = caption.trimmingCharacters(in: .whitespacesAndNewlines)
        var metadata: [String: JSONValue] = ["durationSeconds": .double(recorder.recordedDuration)]
        if !transcript.isEmpty { metadata["transcript"] = .string(transcript) }
        let plan = plan
        let geotag: [String: JSONValue]? = if let plan {
            plan.locationMetadata
        } else if includeLocation {
            await CaptureGeotagger.metadata(location: location, engine: engine, zones: zoneStore)
        } else {
            nil
        }
        if let geotag {
            metadata = CaptureLocationPolicy.merged(formMetadata: metadata, locationMetadata: geotag)
        }

        do {
            let event = try store.create(
                type: .audio,
                fileURL: url,
                mimeType: "audio/mp4",
                createdAt: plan?.createdAt ?? Date(),
                text: text.isEmpty ? nil : text,
                metadata: metadata,
                tzOffsetMin: plan?.tzOffsetMin,
                trip: plan.map { .fixed($0.trip?.id) } ?? .capture(openedDuring: openedTrip)
            )
            producer.submit(event)
            recorder.discard()   // the event has a copy
            dismiss()
        } catch {
            recorder.lastError = error.localizedDescription
        }
    }
}
