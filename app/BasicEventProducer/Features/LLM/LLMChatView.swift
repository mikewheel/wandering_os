import SwiftUI

/// "Start an LLM chat" — prompt a chosen model (Apple on-device or Apple cloud)
/// at a chosen reasoning level, then push the prompt, response, and a little
/// telemetry up as an event.
struct LLMChatView: View {
    @Environment(EventStore.self) private var store
    @Environment(EventProducer.self) private var producer
    @Environment(LocationService.self) private var location
    @Environment(LocationStreamEngine.self) private var engine
    @Environment(PrivacyZoneStore.self) private var zoneStore
    @Environment(AppSettings.self) private var settings
    @Environment(\.dismiss) private var dismiss
    @OpenedTrip private var openedTrip

    @State private var service = LLMService()
    @State private var model: ModelChoice = .default
    @State private var reasoning: ReasoningEffort = .default
    @State private var prompt = ""
    @State private var instructions = ""
    @State private var includeLocation = true
    @State private var response = ""
    @State private var didReason = false
    @State private var reasoningSegments = 0
    @State private var isAvailable = false
    @State private var unavailableReason: String?
    @State private var isRunning = false
    @State private var isSending = false
    @State private var errorText: String?

    var body: some View {
        Form {
            Section("Model") {
                Picker("Model", selection: $model) {
                    ForEach(ModelChoice.allCases) { choice in
                        VStack(alignment: .leading) {
                            Text(choice.label)
                            Text(choice.subtitle).font(.caption).foregroundStyle(.secondary)
                        }
                        .tag(choice)
                    }
                }
                .pickerStyle(.inline)
                .labelsHidden()
            }

            Section {
                Picker("Reasoning", selection: $reasoning) {
                    ForEach(ReasoningEffort.allCases) { Text($0.label).tag($0) }
                }
                .pickerStyle(.segmented)
            } header: {
                Text("Reasoning")
            } footer: {
                Text("How hard the model thinks (iOS 27). Recorded with the event, along with whether it actually ran a reasoning pass.")
            }

            if let reason = unavailableReason {
                Section {
                    Label(reason, systemImage: "exclamationmark.triangle")
                        .foregroundStyle(.orange)
                        .font(.callout)
                } header: {
                    Text("Model unavailable")
                } footer: {
                    Text("You can still capture the prompt below and push it to your endpoint.")
                }
            }

            Section("Prompt") {
                TextField("Ask something…", text: $prompt, axis: .vertical).lineLimit(2...6)
            }

            Section("System instructions (optional)") {
                TextField("You are a helpful assistant.", text: $instructions, axis: .vertical).lineLimit(1...4)
            }

            Section {
                Button(action: { Task { await run() } }) {
                    if isRunning { HStack { ProgressView(); Text("Thinking…") } }
                    else { Label("Run \(model.label)", systemImage: "brain") }
                }
                .disabled(!isAvailable || prompt.trimmed.isEmpty || isRunning)
            }

            if !response.isEmpty {
                Section {
                    Text(response).textSelection(.enabled)
                } header: {
                    Text("Response")
                } footer: {
                    if didReason {
                        Text("Ran a reasoning pass · \(reasoningSegments) segment\(reasoningSegments == 1 ? "" : "s").")
                    }
                }
            }

            IncludeLocationSection(isOn: $includeLocation)

            if let error = errorText {
                Section {
                    Label(error, systemImage: "xmark.octagon").foregroundStyle(.red)
                }
            }
        }
        .navigationTitle("LLM")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button(action: { Task { await send() } }) {
                    if isSending { ProgressView() } else { Text("Send") }
                }
                .disabled(prompt.trimmed.isEmpty || isSending)
            }
        }
        .task {
            model = settings.llmModel
            refreshAvailability()
        }
        .onChange(of: model) {
            settings.llmModel = model
            refreshAvailability()
        }
    }

    /// Re-check the selected model's availability. Cheap and synchronous — safe
    /// to call on every model change.
    private func refreshAvailability() {
        switch service.availability(for: model) {
        case .available:
            isAvailable = true
            unavailableReason = nil
        case .unavailable(let reason):
            isAvailable = false
            unavailableReason = reason
        }
    }

    private func run() async {
        isRunning = true
        errorText = nil
        didReason = false
        reasoningSegments = 0
        defer { isRunning = false }
        do {
            let result = try await service.respond(to: prompt.trimmed, instructions: instructions,
                                                   using: model, reasoning: reasoning)
            response = result.content
            didReason = result.didReason
            reasoningSegments = result.reasoningSegments
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func send() async {
        isSending = true
        defer { isSending = false }
        var metadata: [String: JSONValue] = [
            "modelAvailable": .bool(isAvailable),
            "model": .string(model.metadataID),
            "reasoning": .string(reasoning.rawValue),
        ]
        if !response.isEmpty {
            metadata["response"] = .string(response)
            metadata["didReason"] = .bool(didReason)
            if reasoningSegments > 0 { metadata["reasoningSegments"] = .int(reasoningSegments) }
        }
        let systemInstructions = instructions.trimmed
        if !systemInstructions.isEmpty { metadata["instructions"] = .string(systemInstructions) }
        if let reason = unavailableReason { metadata["unavailableReason"] = .string(reason) }
        if includeLocation,
           let geotag = await CaptureGeotagger.metadata(location: location, engine: engine, zones: zoneStore) {
            metadata = CaptureLocationPolicy.merged(formMetadata: metadata, locationMetadata: geotag)
        }

        let event = store.create(type: .llm, text: prompt.trimmed, metadata: metadata,
                                 trip: .capture(openedDuring: openedTrip))
        producer.submit(event)
        dismiss()
    }
}

private extension String {
    var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
}
