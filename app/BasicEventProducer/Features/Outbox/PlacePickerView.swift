import SwiftUI
import MapKit

/// Choose a new place for an event on a map. The map moves under a fixed pin,
/// and "Use this place" takes the spot under it. The privacy zones are drawn:
/// a spot inside a zone that hides locations cannot be used, as a capture
/// there keeps no coordinates, and inside a zone with a decoy the page shows
/// the decoy (`PlaceEdit.zoneEffect`).
struct PlacePickerView: View {
    @Environment(PrivacyZoneStore.self) private var zoneStore
    @Environment(LocationService.self) private var location
    @Environment(LocationStreamEngine.self) private var engine
    @Environment(\.dismiss) private var dismiss

    /// The event's own place, marked on the map.
    let marked: CLLocationCoordinate2D?
    let onPick: (EventChanges.Place) -> Void

    @State private var position: MapCameraPosition
    /// The coordinate under the pin.
    @State private var center: CLLocationCoordinate2D?
    @State private var isLocating = false
    @State private var locationError: String?

    /// The span shown around a place, as on the event's detail screen.
    private static let span: CLLocationDistance = 600

    /// The map starts at `start`, or at the phone's position when there is none.
    init(start: CLLocationCoordinate2D?, marked: CLLocationCoordinate2D?,
         onPick: @escaping (EventChanges.Place) -> Void) {
        self.marked = marked
        self.onPick = onPick
        _position = State(initialValue: start.map(Self.camera(at:)) ?? .userLocation(fallback: .automatic))
        _center = State(initialValue: start)
    }

    var body: some View {
        VStack(spacing: 0) {
            map
            bar
        }
        .navigationTitle("Choose place")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                Button("Use this place") {
                    guard let picked else { return }
                    onPick(picked)
                    dismiss()
                }
                .disabled(effect?.allowsPick != true)
            }
        }
    }

    // MARK: Map

    private var map: some View {
        Map(position: $position) {
            ForEach(zoneStore.zones) { zone in
                if let boundary = zone.polygonCoordinates {
                    MapPolygon(coordinates: boundary)
                        .foregroundStyle(.red.opacity(0.18))
                        .stroke(.red.opacity(0.6), lineWidth: 1.5)
                } else {
                    MapCircle(center: zone.center.coordinate, radius: zone.radiusM)
                        .foregroundStyle(.red.opacity(0.18))
                        .stroke(.red.opacity(0.6), lineWidth: 1.5)
                }
                if let decoy = zone.maskCoordinate {
                    Annotation(zone.maskTo?.name ?? "Decoy", coordinate: decoy) {
                        Circle()
                            .fill(.blue)
                            .frame(width: 12, height: 12)
                            .overlay(Circle().stroke(.white, lineWidth: 1.5))
                    }
                    .annotationTitles(.hidden)
                }
            }
            if let marked {
                Marker("Event's place", systemImage: "mappin", coordinate: marked)
                    .tint(.gray)
            }
        }
        .onMapCameraChange(frequency: .continuous) { context in
            center = context.region.center
        }
        .overlay {
            // The pin's point marks the center of the map.
            Image(systemName: "mappin")
                .font(.title)
                .foregroundStyle(.red)
                .alignmentGuide(VerticalAlignment.center) { $0[.bottom] }
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        }
    }

    // MARK: Bar

    private var bar: some View {
        VStack(alignment: .leading, spacing: 8) {
            if case .at(let latitude, let longitude)? = picked {
                Text(PlaceEdit.shown(latitude: latitude, longitude: longitude))
                    .font(.footnote.monospacedDigit())
                    .accessibilityLabel("Selected place: \(PlaceEdit.spoken(latitude: latitude, longitude: longitude))")
            }
            if let effect, let message = effect.message {
                Text(message)
                    .font(.footnote)
                    .foregroundStyle(effect.allowsPick ? Color.secondary : Color.red)
            }
            if let locationError {
                Text(locationError)
                    .font(.footnote)
                    .foregroundStyle(.red)
            }
            Button {
                Task { await moveToCurrentLocation() }
            } label: {
                Label("Use current location", systemImage: "location")
            }
            .disabled(isLocating)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding()
        .background(.bar)
    }

    // MARK: State

    private var picked: EventChanges.Place? {
        center.map { PlaceEdit.picked(latitude: $0.latitude, longitude: $0.longitude) }
    }

    private var effect: PlaceEdit.ZoneEffect? {
        guard case .at(let latitude, let longitude)? = picked else { return nil }
        return PlaceEdit.zoneEffect(latitude: latitude, longitude: longitude, filter: zoneStore.filter)
    }

    private static func camera(at coordinate: CLLocationCoordinate2D) -> MapCameraPosition {
        .region(MKCoordinateRegion(center: coordinate, latitudinalMeters: span, longitudinalMeters: span))
    }

    /// Moves the map to the phone's position: the fix in hand when it is fresh
    /// enough for a capture, else a new one. A trip marker can ask for a fix
    /// meanwhile; the request then asks again, as a new lodging zone's does.
    private func moveToCurrentLocation() async {
        isLocating = true
        locationError = nil
        defer { isLocating = false }
        let held = CaptureGeotagger.latestFix(location: location, engine: engine)
        let fix: CLLocation
        if let held, CaptureLocationPolicy.source(latestFixTimestamp: held.timestamp) == .reuse {
            fix = held
        } else {
            do {
                fix = try await location.currentLocationAskingAgain()
            } catch {
                locationError = error.localizedDescription
                return
            }
        }
        withAnimation { position = Self.camera(at: fix.coordinate) }
        center = fix.coordinate
    }
}
