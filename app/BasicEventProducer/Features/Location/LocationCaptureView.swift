import SwiftUI
import CoreLocation

/// "Send a single location point" and "Track location" (profile-based streaming).
struct LocationCaptureView: View {
    @Environment(EventStore.self) private var store
    @Environment(EventProducer.self) private var producer
    @Environment(AppSettings.self) private var settings
    @Environment(LocationService.self) private var location
    @Environment(LocationStreamEngine.self) private var engine
    @Environment(PrivacyZoneStore.self) private var zoneStore
    @Environment(TripManager.self) private var trips
    @OpenedTrip private var openedTrip

    @State private var isCapturing = false
    /// Why the last tap on "Capture location now" sent nothing.
    @State private var captureError: String?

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
                .disabled(isCapturing || !zoneStore.areKnown)
            } header: {
                Text("Single point")
            } footer: {
                Text(zoneStore.areKnown ? "Grabs one timestamped GPS fix and sends it." : ZoneFilter.incompleteNotice)
            }

            Section {
                Toggle(isOn: streamingBinding) {
                    Label("Track location", systemImage: "location.north.line.fill")
                }
                .disabled(trips.isPaused)
                profilePicker
            } header: {
                Text("Continuous tracking")
            } footer: {
                if trips.isPaused {
                    Text("Tracking is off while the trip is paused. Resume the trip on the Capture tab to track again.")
                } else {
                    Text("Distance-based capture on the \(settings.locationProfile.label) profile; fixes upload as one batch per minute. Pausing or ending a trip stops tracking. If you swipe the app closed during a trip, tracking stops until you open the app again. Change the profile in Settings while idle.")
                }
            }

            if engine.isStreaming {
                Section("Session") {
                    LabeledContent("State", value: engine.phase == .camped ? "Camped (auto)" : "Streaming")
                    LabeledContent("Fixes this session", value: "\(engine.sessionFixCount)")
                    LabeledContent("Buffered for upload", value: "\(engine.bufferedCount)")
                    if let flushed = engine.lastFlushAt {
                        LabeledContent("Last flush", value: flushed.formatted(date: .omitted, time: .standard))
                    }
                }
            }

            if let latest = location.latest {
                Section("Latest fix") {
                    LabeledContent("Latitude", value: String(format: "%.6f", latest.coordinate.latitude))
                    LabeledContent("Longitude", value: String(format: "%.6f", latest.coordinate.longitude))
                    LabeledContent("Accuracy", value: String(format: "±%.0f m", latest.horizontalAccuracy))
                    LabeledContent("Altitude", value: String(format: "%.0f m", latest.altitude))
                }
            }

            if let error = captureError ?? engine.lastError {
                Section {
                    Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
                }
            }
        }
        .navigationTitle("Location")
        .navigationBarTitleDisplayMode(.inline)
    }

    @ViewBuilder private var profilePicker: some View {
        @Bindable var settings = settings
        Picker("Profile", selection: $settings.locationProfile) {
            ForEach(LocationProfile.allCases) { profile in
                Text(profile.label).tag(profile)
            }
        }
        .disabled(engine.isStreaming)
    }

    private var streamingBinding: Binding<Bool> {
        Binding(
            get: { engine.isStreaming },
            set: { shouldStream in
                if shouldStream { engine.start() } else { engine.stop() }
            }
        )
    }

    private func captureSingle() async {
        isCapturing = true
        captureError = nil
        defer { isCapturing = false }
        do {
            let fix = try await location.currentLocation()
            // Capture-drop inside privacy zones (PRD §4.6) applies to single
            // fixes too — the coordinate never enters the queue.
            guard !zoneStore.filter.excludes(lat: fix.coordinate.latitude,
                                             lon: fix.coordinate.longitude) else {
                captureError = "Inside a privacy zone — fix not captured."
                return
            }
            let event = store.create(type: .location, metadata: LocationService.metadata(for: fix),
                                     trip: .capture(openedDuring: openedTrip))
            producer.submit(event)
        } catch {
            captureError = error.localizedDescription
        }
    }
}
