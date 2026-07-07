import SwiftUI

/// "Start an LLM chat" — prompt a chosen model (Apple on-device, Apple cloud, or
/// Claude), then push both the prompt and the response up as an event.
struct LLMChatView: View {
    @Environment(EventStore.self) private var store
    @Environment(EventProducer.self) private var producer
    @Environment(LocationService.self) private var location
    @Environment(LocationStreamEngine.self) private var engine
    @Environment(PrivacyZoneStore.self) private var zoneStore
    @Environment(AppSettings.self) private var settings
    @Environment(\.dismiss) private var dismiss

    @State private var service = LLMService()
    @State private var model: ModelChoice = .default
    @State private var prompt = ""
    @State private var instructions = ""
    @State private var includeLocation = true
    @State private var response = ""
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
                Section("Response") {
                    Text(response).textSelection(.enabled)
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

    /// Re-check the selected model's availability (also picks up a freshly typed
    /// API key). Cheap and synchronous — safe to call on every model change.
    private func refreshAvailability() {
        service.anthropicAPIKey = settings.anthropicAPIKey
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
        defer { isRunning = false }
        do {
            service.anthropicAPIKey = settings.anthropicAPIKey
            response = try await service.respond(to: prompt.trimmed, instructions: instructions, using: model)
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
        ]
        if !response.isEmpty { metadata["response"] = .string(response) }
        let systemInstructions = instructions.trimmed
        if !systemInstructions.isEmpty { metadata["instructions"] = .string(systemInstructions) }
        if let reason = unavailableReason { metadata["unavailableReason"] = .string(reason) }
        if includeLocation,
           let geotag = await CaptureGeotagger.metadata(location: location, engine: engine, zones: zoneStore) {
            metadata = CaptureLocationPolicy.merged(formMetadata: metadata, locationMetadata: geotag)
        }

        let event = store.create(type: .llm, text: prompt.trimmed, metadata: metadata)
        await producer.trySend(event)
        dismiss()
    }
}

private extension String {
    var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
}
