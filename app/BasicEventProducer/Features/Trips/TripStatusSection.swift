import SwiftUI

/// Active-trip banner + Start/End controls, shared by the Capture and Outbox tabs.
struct TripStatusSection: View {
    @Environment(TripManager.self) private var trips

    @State private var showStart = false
    @State private var showEnd = false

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
            } else {
                Button { showStart = true } label: {
                    Label {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Start Trip")
                            Text("Stamp every capture with a tripId").font(.caption).foregroundStyle(.secondary)
                        }
                    } icon: {
                        Image(systemName: "flag").foregroundStyle(.tint)
                    }
                }
            }
        }
        .sheet(isPresented: $showStart) { StartTripSheet() }
        .sheet(isPresented: $showEnd) { EndTripSheet() }
    }
}
