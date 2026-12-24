import SwiftUI
import MapKit

/// A whole location-stream session: polyline of every fix with the latest fix
/// highlighted, plus footer stats (fixes, duration, km, avg hAcc) — PRD §4.2.
/// A fix deleted from its own screen leaves this one as well.
struct StreamSessionDetailView: View {
    let session: StreamSessionGroup

    var body: some View {
        WhileStored(session.events) { stored in
            StreamSessionDetails(session: StreamSessionGroup(id: session.id, events: stored,
                                                             aggregateStatus: session.aggregateStatus))
        }
    }
}

/// The fixes of a deleted trip read "Trip deleted" in place of their delivery
/// status, as in the Outbox.
private struct StreamSessionDetails: View {
    @Environment(TripManager.self) private var trips
    let session: StreamSessionGroup

    var body: some View {
        List {
            Section {
                Map(initialPosition: .automatic, interactionModes: [.pan, .zoom]) {
                    MapPolyline(coordinates: coordinates)
                        .stroke(.blue, lineWidth: 3)
                    if let last = coordinates.last {
                        Marker("Latest fix", systemImage: "location.north.line.fill", coordinate: last)
                            .tint(.blue)
                    }
                }
                .frame(height: 320)
                .listRowInsets(EdgeInsets())
            }

            Section("Session") {
                LabeledContent("Fixes", value: "\(session.events.count)")
                LabeledContent("Duration", value: durationText)
                LabeledContent("Distance", value: distanceText)
                LabeledContent("Avg accuracy", value: accuracyText)
                LabeledContent("Started", value: session.startedAt.formatted(date: .abbreviated, time: .standard))
            }

            Section("Fixes") {
                ForEach(session.events) { event in
                    NavigationLink { EventDetailView(event: event) } label: {
                        HStack {
                            EventStatusLabel(event: event, tripDeleted: trips.isDeleted(event.tripId))
                            Text(event.createdAt.formatted(date: .omitted, time: .standard))
                            Spacer()
                            if let accuracy = event.horizontalAccuracy {
                                Text("±\(Int(accuracy)) m").font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                }
            }
        }
        .navigationTitle("Location stream")
        .navigationBarTitleDisplayMode(.inline)
    }

    /// Fix coordinates in capture order.
    private var coordinates: [CLLocationCoordinate2D] {
        session.chronological.compactMap(\.coordinate)
    }

    private var durationText: String {
        let seconds = max(0, session.endedAt.timeIntervalSince(session.startedAt))
        return Duration.seconds(seconds).formatted(.time(pattern: .minuteSecond))
    }

    private var distanceText: String {
        let points = session.chronological.compactMap { event -> (lat: Double, lon: Double)? in
            guard let lat = event.latitude, let lon = event.longitude else { return nil }
            return (lat, lon)
        }
        let km = GeoMath.pathMeters(points) / 1000
        return String(format: "%.2f km", km)
    }

    private var accuracyText: String {
        let accuracies = session.events.compactMap(\.horizontalAccuracy)
        guard !accuracies.isEmpty else { return "—" }
        return String(format: "±%.0f m", accuracies.reduce(0, +) / Double(accuracies.count))
    }
}
