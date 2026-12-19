import SwiftUI

/// Active-trip banner + Start/Pause/End controls, shared by the Capture and
/// Outbox tabs. While a trip is active it also hosts the "I'm staying here" quick
/// action (two taps → lodging privacy zone at the current fix, PRD §4.6).
struct TripStatusSection: View {
    @Environment(TripManager.self) private var trips
    @Environment(PrivacyZoneStore.self) private var zoneStore
    @Environment(LocationService.self) private var location
    @Environment(LocationStreamEngine.self) private var engine
    @Environment(EventStore.self) private var store
    @Environment(EventProducer.self) private var producer

    @State private var showStart = false
    @State private var showEnd = false
    @State private var isCreatingZone = false
    @State private var createdZoneName: String?

    var body: some View {
        Section {
            // The sheets hang on this row, which stays when a trip starts or ends.
            // On the section they would belong to every row, and a row that
            // appears while a sheet is up presents it again.
            VStack(alignment: .leading) { statusRow }
                .sheet(isPresented: $showStart) { StartTripSheet() }
                .sheet(isPresented: $showEnd) { EndTripSheet() }
                .alert("Privacy zone created",
                       isPresented: Binding(get: { createdZoneName != nil },
                                            set: { if !$0 { createdZoneName = nil } })) {
                    Button("OK") { createdZoneName = nil }
                } message: {
                    Text("“\(createdZoneName ?? "")” — fixes within 400 m stay on this phone. Adjust it under Settings → Privacy zones.")
                }

            if trips.hasActiveTrip {
                if trips.isPaused {
                    Button { resume() } label: {
                        Label("Resume trip", systemImage: "play.fill")
                    }
                } else {
                    Button { pause() } label: {
                        Label("Pause trip", systemImage: "pause.fill")
                    }
                }

                Button(action: { Task { await stayHere() } }) {
                    HStack {
                        Label("I'm staying here", systemImage: "bed.double.fill")
                        Spacer()
                        if isCreatingZone { ProgressView() }
                    }
                }
                .disabled(isCreatingZone)
            }
        } footer: {
            if trips.isPaused {
                Text(trips.activeTrip?.resumeTracking == true
                     ? "Location tracking is off and restarts when you resume. You can still capture things yourself."
                     : "You can still capture things yourself while the trip is paused.")
            }
        }
    }

    @ViewBuilder private var statusRow: some View {
        if let trip = trips.activeTrip {
            HStack(spacing: 12) {
                Image(systemName: trip.pausedAt == nil ? "flag.fill" : "pause.circle.fill")
                    .foregroundStyle(trip.pausedAt == nil ? .green : .orange)
                    .frame(width: 26)
                VStack(alignment: .leading, spacing: 2) {
                    Text(trip.name).font(.subheadline).fontWeight(.medium)
                    if let pausedAt = trip.pausedAt {
                        Text("Paused since \(pausedAt.formatted(date: .abbreviated, time: .shortened))")
                            .font(.caption)
                            .foregroundStyle(.orange)
                    } else {
                        Text("Trip active since \(trip.startedAt.formatted(date: .abbreviated, time: .shortened))")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                Spacer(minLength: 8)
                Button("End") { showEnd = true }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
            }
        } else {
            Button { showStart = true } label: {
                Label {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Start Trip")
                        Text("Group events together under a single journey").font(.caption).foregroundStyle(.secondary)
                    }
                } icon: {
                    Image(systemName: "flag").foregroundStyle(.tint)
                }
            }
        }
    }

    /// Tracking stops first, so its last fixes come before the pause.
    private func pause() {
        guard trips.pauseTrip(trackingWasOn: engine.isStreaming) else { return }
        engine.stop()
        let event = marker(.tripPause)
        Task { await producer.trySend(event) }
    }

    private func resume() {
        guard case .resumed(let restartTracking) = trips.resumeTrip() else { return }
        let event = marker(.tripResume)
        if restartTracking { engine.start() }
        Task { await producer.trySend(event) }
    }

    private func marker(_ type: EventType) -> Event {
        store.createTripMarker(type, latestFix: CaptureGeotagger.latestFix(location: location, engine: engine),
                               filter: zoneStore.filter)
    }

    /// Lodging zone at the current fix — the SF-hotel case, two taps.
    private func stayHere() async {
        isCreatingZone = true
        defer { isCreatingZone = false }
        guard let fix = try? await location.currentLocation() else {
            createdZoneName = nil
            return
        }
        let locality = await ReverseGeocoder.locality(for: fix)
        let zone = zoneStore.addLodgingZone(at: fix.coordinate, locality: locality)
        createdZoneName = zone.name
    }
}
