import SwiftUI
import MapKit

/// A whole location-stream session: polyline of every fix with the latest fix
/// highlighted, plus footer stats (fixes, duration, km, avg hAcc) — PRD §4.2.
/// The fixes of a trip deleted on another device read "Trip deleted" in place
/// of their delivery status, as in the Outbox.
struct StreamSessionDetailView: View {
    @Environment(TripManager.self) private var trips
    private let session: StreamSessionGroup

    /// Leaves out fixes deleted from their own detail screen since the Outbox built the session.
    init(session: StreamSessionGroup) {
        self.session = StreamSessionGroup(id: session.id, events: session.events.filter(\.isStored))
    }

    var body: some View {
        WhileStored(session.events) { details }
    }

    private var details: some View {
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
                            if trips.isDeleted(event.tripId) {
                                TripDeletedLabel()
                            } else {
                                StatusBadge(status: event.status)
                            }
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
