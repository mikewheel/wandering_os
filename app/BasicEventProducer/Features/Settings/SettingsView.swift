import SwiftUI

struct SettingsView: View {
    @Environment(AppSettings.self) private var settings
    @Environment(LocationStreamEngine.self) private var engine
    @Environment(LiveModeService.self) private var live

    var body: some View {
        @Bindable var settings = settings
        NavigationStack {
            Form {
                Section {
                    TextField("https://api.example.com/produce", text: $settings.produceURLString)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                    endpointHint(for: settings.produceURLString, url: settings.produceURL,
                                 emptyHint: "No endpoint — events stay in the local Outbox.")
                } header: {
                    Text("Produce (push) endpoint")
                } footer: {
                    Text("Events are POSTed here as multipart/form-data. Leave blank to store everything locally.")
                }

                Section {
                    TextField("https://api.example.com/consume", text: $settings.consumeURLString)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                } header: {
                    Text("Consume (pull) endpoint")
                } footer: {
                    Text("Reserved for the future Inbox / fetch-incoming-events flow.")
                }

                Section {
                    TextField("https://blog.example.com", text: $settings.blogBaseURLString)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                } header: {
                    Text("Blog base URL")
                } footer: {
                    Text("The Blog tab mirrors <base>/trips/<tripId>/ for the active trip.")
                }

                Section("Auth") {
                    SecureField("Bearer token (optional)", text: $settings.authToken)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }

                Section("Behaviour") {
                    Toggle("Auto-send on capture", isOn: $settings.autoSend)
                    Toggle("Attach device context", isOn: $settings.attachDeviceContext)
                }

                Section {
                    Toggle("Live stream (Flink)", isOn: Binding(
                        get: { live.desiredOn },
                        set: { on in Task { await live.setLive(on: on) } }
                    ))
                    .disabled(!live.hasEndpoint || live.isBusy)

                    LabeledContent("Status") {
                        HStack(spacing: 6) {
                            if live.isBusy { ProgressView() }
                            Text(live.displayStatus).foregroundStyle(.secondary)
                        }
                    }

                    Button {
                        Task { await live.refresh() }
                    } label: {
                        Label("Refresh status", systemImage: "arrow.clockwise")
                    }
                    .disabled(!live.hasEndpoint || live.isBusy)

                    if let error = live.lastError {
                        Label(error, systemImage: "exclamationmark.triangle")
                            .font(.caption).foregroundStyle(.orange)
                    }

                    TextField("Live endpoint override (optional)", text: $settings.liveURLString)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                } header: {
                    Text("Live mode")
                } footer: {
                    Text("Turns the paid Flink stream job on or off from here — the step that otherwise needs `just live-up` at a laptop. It powers live stats and stay markers on the published trip page. Running costs ~$5.30/day and stays on until you turn it off (there is no auto-off). Starting or stopping takes a few minutes. Defaults to the produce host's /v1/live; override above only if it lives elsewhere.")
                }

                Section {
                    Picker("Photo quality", selection: $settings.photoUploadOriginal) {
                        Text("Optimized").tag(false)
                        Text("Original").tag(true)
                    }
                    Toggle("Wi-Fi only for large attachments", isOn: $settings.wifiOnlyLargeAttachments)
                } header: {
                    Text("Uploads")
                } footer: {
                    if settings.photoUploadOriginal {
                        Text("⚠︎ Original photos may exceed the server's 4 MB attachment cap and fail to send. Optimized re-encodes to a 2048 px JPEG (~1–2 MB). Attachments over 2 MB wait for Wi-Fi when the toggle is on.")
                    } else {
                        Text("Optimized re-encodes photos to a 2048 px JPEG (~1–2 MB). Attachments over 2 MB wait for Wi-Fi when the toggle is on.")
                    }
                }

                Section {
                    Picker("Tracking profile", selection: $settings.locationProfile) {
                        ForEach(LocationProfile.allCases) { profile in
                            VStack(alignment: .leading) {
                                Text(profile.label)
                                Text(profile.subtitle).font(.caption).foregroundStyle(.secondary)
                            }
                            .tag(profile)
                        }
                    }
                    .pickerStyle(.inline)
                    .labelsHidden()
                    .disabled(engine.isStreaming)
                    LabeledContent("Streaming", value: streamStats)
                } header: {
                    Text("Location streaming")
                } footer: {
                    Text("Distance-based capture; fixes upload as one batch every 60 s / 20 fixes. Camp mode engages automatically after 5 min without movement.")
                }

                Section {
                    NavigationLink {
                        PrivacyZonesView()
                    } label: {
                        Label("Privacy zones", systemImage: "shield.lefthalf.filled")
                    }
                } header: {
                    Text("Privacy")
                } footer: {
                    Text("Fixes inside a zone are dropped at capture and never queued.")
                }

                Section {
                    Picker("Default model", selection: $settings.llmModel) {
                        ForEach(ModelChoice.allCases) { choice in
                            Text(choice.label).tag(choice)
                        }
                    }
                    SecureField("Anthropic API key (optional)", text: $settings.anthropicAPIKey)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                } header: {
                    Text("AI model")
                } footer: {
                    Text("On-device runs privately on your iPhone. Apple cloud and Claude need iOS 27, built with the Xcode 27 beta. The Claude key is billed to your Anthropic account and — bundled in the app — is dev-only; use a proxy before shipping.")
                }

                Section("About") {
                    LabeledContent("App version", value: DeviceContext.appVersion)
                    LabeledContent("Device", value: DeviceContext.modelIdentifier)
                }
            }
            .navigationTitle("Settings")
            .task {
                if live.hasEndpoint { await live.refresh() }
            }
        }
    }

    private var streamStats: String {
        switch engine.phase {
        case .idle:
            return "Idle"
        case .streaming:
            return "\(engine.sessionFixCount) fixes · \(engine.bufferedCount) buffered"
        case .camped:
            return "Camped · \(engine.sessionFixCount) fixes"
        }
    }

    @ViewBuilder
    private func endpointHint(for raw: String, url: URL?, emptyHint: String) -> some View {
        if raw.trimmingCharacters(in: .whitespaces).isEmpty {
            Label(emptyHint, systemImage: "internaldrive")
                .font(.caption).foregroundStyle(.secondary)
        } else if url == nil {
            Label("Not a valid URL", systemImage: "exclamationmark.triangle")
                .font(.caption).foregroundStyle(.orange)
        } else {
            Label("Ready", systemImage: "checkmark.circle")
                .font(.caption).foregroundStyle(.green)
        }
    }
}
