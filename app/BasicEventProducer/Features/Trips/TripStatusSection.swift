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
    @State private var zoneError: String?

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
                .alert("No privacy zone created",
                       isPresented: Binding(get: { zoneError != nil },
                                            set: { if !$0 { zoneError = nil } })) {
                    Button("OK") { zoneError = nil }
                } message: {
                    Text(zoneError ?? "")
                }

            if trips.hasActiveTrip {
                if trips.isPaused {
                    Button { lifecycle.resume() } label: {
                        Label("Resume trip", systemImage: "play.fill")
                    }
                } else {
                    Button { lifecycle.pause() } label: {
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
            if trips.isPaused { Text(pausedNotice) }
        }
    }

    private var pausedNotice: String {
        guard trips.activeTrip?.resumeTracking == true else {
            return "You can still capture things yourself while the trip is paused."
        }
        let tracking = zoneStore.areKnown
            ? "Location tracking is off and restarts when you resume."
            : "Location tracking is off and cannot restart, because privacy zones may be missing on this phone. "
                + "See Settings → Privacy zones."
        return "\(tracking) You can still capture things yourself."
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

    private var lifecycle: TripLifecycle {
        TripLifecycle(trips: trips, store: store, producer: producer,
                      location: location, engine: engine, zones: zoneStore)
    }

    /// Lodging zone at the current fix — the SF-hotel case, two taps. A pause,
    /// resume or end marker, or the End sheet, can ask for a fix while this
    /// waits for one; the request asks again then, so the zone still gets its
    /// fix, and the marker's request is the one that ends without.
    private func stayHere() async {
        isCreatingZone = true
        defer { isCreatingZone = false }
        do {
            let fix = try await location.currentLocationAskingAgain()
            let locality = await ReverseGeocoder.locality(for: fix)
            createdZoneName = zoneStore.addLodgingZone(at: fix.coordinate, locality: locality).name
        } catch {
            zoneError = error.localizedDescription
        }
    }
}
