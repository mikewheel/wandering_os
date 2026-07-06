import SwiftUI

/// Active-trip banner + Start/End controls, shared by the Capture and Outbox
/// tabs. While a trip is active it also hosts the "I'm staying here" quick
/// action (two taps → lodging privacy zone at the current fix, PRD §4.6).
struct TripStatusSection: View {
    @Environment(TripManager.self) private var trips
    @Environment(PrivacyZoneStore.self) private var zoneStore
    @Environment(LocationService.self) private var location

    @State private var showStart = false
    @State private var showEnd = false
    @State private var isCreatingZone = false
    @State private var createdZoneName: String?

    var body: some View {
        Section {
            if let trip = trips.activeTrip {
                HStack(spacing: 12) {
                    Image(systemName: "flag.fill")
                        .foregroundStyle(.green)
                        .frame(width: 26)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(trip.name).font(.subheadline).fontWeight(.medium)
                        Text("Trip active since \(trip.startedAt.formatted(date: .abbreviated, time: .shortened))")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    Spacer(minLength: 8)
                    Button("End") { showEnd = true }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                }

                Button(action: { Task { await stayHere() } }) {
                    HStack {
                        Label("I'm staying here", systemImage: "bed.double.fill")
                        Spacer()
                        if isCreatingZone { ProgressView() }
                    }
                }
                .disabled(isCreatingZone)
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
        .sheet(isPresented: $showStart) { StartTripSheet() }
        .sheet(isPresented: $showEnd) { EndTripSheet() }
        .alert("Privacy zone created",
               isPresented: Binding(get: { createdZoneName != nil },
                                    set: { if !$0 { createdZoneName = nil } })) {
            Button("OK") { createdZoneName = nil }
        } message: {
            Text("“\(createdZoneName ?? "")” — fixes within 400 m stay on this phone. Adjust it under Settings → Privacy zones.")
        }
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
