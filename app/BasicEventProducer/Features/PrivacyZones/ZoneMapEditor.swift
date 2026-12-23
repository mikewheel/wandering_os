import SwiftUI
import MapKit

/// The map screen of the zone editor. The map moves under a fixed crosshair,
/// and the buttons act on the coordinate under it: add or move a point of the
/// shape, move the pin, or set the decoy. A finger never covers the spot being
/// placed, and every action is a button, so the screen works with VoiceOver.
///
/// Tapping a point selects it and brings it under the crosshair; the arrows
/// select points without a tap. In Decoy mode, tapping a labelled place offers
/// it as the decoy. The rules and the zone itself live in `ZoneDraft`.
struct ZoneMapEditor: View {
    enum Mode: String, CaseIterable, Identifiable, Hashable {
        case shape = "Shape"
        case pin = "Pin"
        case decoy = "Decoy"

        var id: Self { self }
    }

    @Binding var draft: ZoneDraft
    let otherZones: [PrivacyZone]
    @State private var mode: Mode

    @State private var camera: MapCameraPosition
    @State private var viewport: MapViewport
    @State private var selection: MapSelection<Int>?
    /// Earlier drafts, newest last.
    @State private var undoStack: [ZoneDraft] = []
    @State private var satellite = false

    init(draft: Binding<ZoneDraft>, otherZones: [PrivacyZone], mode: Mode) {
        _draft = draft
        self.otherZones = otherZones.filter { $0.id != draft.wrappedValue.id }
        let center = draft.wrappedValue.center.coordinate
        let span = max(draft.wrappedValue.zone.radiusM, 150) * 3
        _camera = State(initialValue: .region(MKCoordinateRegion(center: center, latitudinalMeters: span,
                                                                 longitudinalMeters: span)))
        _viewport = State(initialValue: MapViewport(center: center, distance: span * 2))
        let start: Mode = if case .kept = draft.wrappedValue.boundary, mode == .shape { .pin } else { mode }
        _mode = State(initialValue: start)
    }

    /// A boundary set outside the app is replaced from the sheet, which asks
    /// first, so the map offers no Shape mode for it.
    private var modes: [Mode] {
        if case .kept = draft.boundary { return [.pin, .decoy] }
        return Mode.allCases
    }

    private var selectedPoint: Int? { mode == .shape ? selection?.value : nil }
    private var selectedPlace: MapFeature? { mode == .decoy ? selection?.feature : nil }
    private var crosshair: PrivacyZone.Center { PrivacyZone.Center(viewport.center) }

    var body: some View {
        VStack(spacing: 0) {
            banner
            map
            controls
        }
        .navigationTitle("Edit on map")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button(action: undo) {
                    Label("Undo", systemImage: "arrow.uturn.backward")
                }
                .disabled(undoStack.isEmpty)
                Button(satellite ? "Map" : "Satellite") { satellite.toggle() }
            }
        }
        .onChange(of: mode) { selection = nil }
        .onChange(of: selectedPoint) { _, index in
            // Bring the selected point under the crosshair, ready to be moved.
            guard let index, draft.points.indices.contains(index) else { return }
            withAnimation {
                camera = .camera(MapCamera(centerCoordinate: draft.points[index].coordinate,
                                           distance: viewport.distance))
            }
        }
    }

    // MARK: Map

    private var map: some View {
        Map(position: $camera, selection: $selection) {
            ForEach(otherZones) { zone in
                if let ring = zone.polygonCoordinates {
                    MapPolygon(coordinates: ring)
                        .foregroundStyle(.gray.opacity(0.2))
                        .stroke(.gray, lineWidth: 1)
                } else {
                    MapCircle(center: zone.center.coordinate, radius: zone.radiusM)
                        .foregroundStyle(.gray.opacity(0.2))
                        .stroke(.gray, lineWidth: 1)
                }
            }

            boundary

            Marker("Pin", systemImage: draft.kind.systemImage, coordinate: draft.center.coordinate)
                .tint(.red)

            if mode == .shape {
                ForEach(Array(draft.points.enumerated()), id: \.offset) { index, point in
                    Annotation("Point \(index + 1)", coordinate: point.coordinate) {
                        PointHandle(number: index + 1, isSelected: selectedPoint == index) {
                            selection = MapSelection(index)
                        }
                    }
                    .annotationTitles(.hidden)
                    .tag(MapSelection(index))
                }
            }

            if let decoy = draft.decoy {
                Annotation(draft.decoyName.isEmpty ? "Decoy" : draft.decoyName, coordinate: decoy.coordinate) {
                    Circle()
                        .fill(.blue)
                        .frame(width: 14, height: 14)
                        .overlay(Circle().stroke(.white, lineWidth: 2))
                }
                .annotationTitles(.hidden)
            }
        }
        .mapStyle(satellite ? .hybrid : .standard)
        .mapFeatureSelectionDisabled { _ in mode != .decoy }
        .onMapCameraChange(frequency: .continuous) { context in
            viewport.center = context.region.center
            viewport.distance = context.camera.distance
        }
        .overlay {
            Image(systemName: "plus")
                .font(.title2.weight(.semibold))
                .foregroundStyle(.black)
                .shadow(color: .white, radius: 1)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        }
    }

    @MapContentBuilder private var boundary: some MapContent {
        switch draft.boundary {
        case .circle:
            MapCircle(center: draft.center.coordinate, radius: draft.radiusM)
                .foregroundStyle(.red.opacity(0.18))
                .stroke(.red.opacity(0.7), lineWidth: 1.5)
        case .kept:
            // A ring the app cannot read leaves the circle as the boundary.
            if let ring = draft.zone.polygonCoordinates {
                MapPolygon(coordinates: ring)
                    .foregroundStyle(.red.opacity(0.18))
                    .stroke(.red.opacity(0.7), lineWidth: 1.5)
            } else {
                MapCircle(center: draft.center.coordinate, radius: draft.radiusM)
                    .foregroundStyle(.red.opacity(0.18))
                    .stroke(.red.opacity(0.7), lineWidth: 1.5)
            }
        case .drawn(let points):
            if points.count >= 3 {
                MapPolygon(coordinates: points.map(\.coordinate))
                    .foregroundStyle(.red.opacity(0.18))
                    .stroke(.red.opacity(0.7), lineWidth: 1.5)
            } else if points.count == 2 {
                MapPolyline(coordinates: points.map(\.coordinate))
                    .stroke(.red.opacity(0.7), lineWidth: 1.5)
            }
        }
    }

    // MARK: Banner

    /// The first problem with the boundary or the decoy, or what to do next.
    private var banner: some View {
        let issue = draft.issues(among: otherZones).first { $0.subject != .name }
        return Text(issue?.message ?? hint)
            .font(.footnote)
            .foregroundStyle(issue == nil ? Color.secondary : Color.red)
            .multilineTextAlignment(.center)
            .padding(.horizontal)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity)
            .background(.bar)
    }

    private var hint: String {
        switch mode {
        case .shape:
            guard case .drawn(let points) = draft.boundary else {
                return "Draw a shape to replace the circle."
            }
            if let index = selectedPoint {
                return "Move the map to where point \(index + 1) belongs, then tap Move here."
            }
            return points.isEmpty
                ? "Move the map until the crosshair is on a corner of the zone, then tap Add point."
                : "Add the next corner, or tap a point to move or delete it."
        case .pin:
            return "The pin marks the place the zone hides. Put it under the crosshair and tap Move pin here."
        case .decoy:
            return "Choose a public place inside the zone, such as a station: tap a labelled place, or put it under the crosshair."
        }
    }

    // MARK: Controls

    private var controls: some View {
        VStack(spacing: 10) {
            Picker("Mode", selection: $mode) {
                ForEach(modes) { Text($0.rawValue).tag($0) }
            }
            .pickerStyle(.segmented)

            switch mode {
            case .shape: shapeControls
            case .pin:
                Button("Move pin here") { change { $0.movePin(to: crosshair) } }
            case .decoy: decoyControls
            }
        }
        .buttonStyle(.bordered)
        .controlSize(.large)
        .lineLimit(1)
        .padding()
        .background(.bar)
    }

    @ViewBuilder private var shapeControls: some View {
        if case .drawn(let points) = draft.boundary {
            if !points.isEmpty {
                HStack {
                    Button { step(-1) } label: {
                        Image(systemName: "chevron.left").frame(minWidth: 28, minHeight: 28)
                    }
                    .accessibilityLabel("Previous point")
                    Text(selectedPoint.map { "Point \($0 + 1) of \(points.count)" } ?? ZoneDraft.pointCount(points.count))
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity)
                    Button { step(1) } label: {
                        Image(systemName: "chevron.right").frame(minWidth: 28, minHeight: 28)
                    }
                    .accessibilityLabel("Next point")
                }
            }
            ViewThatFits(in: .horizontal) {
                HStack { pointButtons(points) }
                VStack { pointButtons(points) }
            }
        } else {
            Button("Draw a shape") { change { $0.startShape() } }
        }
    }

    @ViewBuilder private func pointButtons(_ points: [ZoneDraft.Point]) -> some View {
        let full = points.count >= ZoneDraft.maxDrawnPoints
        if let index = selectedPoint {
            Button("Move here") { change { $0.movePoint(at: index, to: crosshair) } }
            Button("Delete", role: .destructive) {
                change { $0.removePoint(at: index) }
                selection = nil
            }
            Button("Add after") {
                var added = index
                change { added = $0.addPoint(crosshair, after: index) }
                selection = MapSelection(added)
            }
            .disabled(full)
        } else {
            Button("Add point") { change { $0.addPoint(crosshair) } }
                .disabled(full)
        }
    }

    @ViewBuilder private var decoyControls: some View {
        HStack {
            if let place = selectedPlace {
                Button("Use \(place.title ?? "this place")") {
                    change { $0.setDecoy(PrivacyZone.Center(place.coordinate), name: place.title) }
                    selection = nil
                }
            } else {
                Button("Set decoy here") { change { $0.setDecoy(crosshair) } }
            }
            if draft.decoy != nil {
                Button("Remove", role: .destructive) { change { $0.clearDecoy() } }
                    .accessibilityLabel("Remove the decoy")
            }
        }
    }

    // MARK: Actions

    /// Selects the neighbouring point, so a point can be reached without tapping it.
    private func step(_ offset: Int) {
        let count = draft.points.count
        guard count > 0 else { return }
        let next = selectedPoint.map { ($0 + offset + count) % count } ?? (offset > 0 ? 0 : count - 1)
        selection = MapSelection(next)
    }

    /// Applies an edit, keeping the draft before it for Undo.
    private func change(_ edit: (inout ZoneDraft) -> Void) {
        let before = draft
        edit(&draft)
        if draft != before { undoStack.append(before) }
    }

    private func undo() {
        guard let last = undoStack.popLast() else { return }
        draft = last
        selection = nil
    }
}

/// The coordinate under the crosshair and the camera's distance, kept current
/// while the map moves. A reference outside SwiftUI's view state, so that
/// panning does not redraw the map's content on every frame.
final class MapViewport {
    var center: CLLocationCoordinate2D
    var distance: CLLocationDistance

    init(center: CLLocationCoordinate2D, distance: CLLocationDistance) {
        self.center = center
        self.distance = distance
    }
}

/// A numbered point of a drawn shape. The circle is small so the map around it
/// stays visible, and the tap area around it is 44 points.
private struct PointHandle: View {
    let number: Int
    let isSelected: Bool
    /// Selects the point from VoiceOver, which activates the handle itself.
    let select: () -> Void

    var body: some View {
        Text("\(number)")
            .font(.caption2.weight(.semibold))
            .foregroundStyle(.black)
            .frame(width: 26, height: 26)
            .background(Circle().fill(isSelected ? Color.yellow : Color.white))
            .overlay(Circle().stroke(.red, lineWidth: 2))
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Point \(number)")
            .accessibilityAddTraits(isSelected ? [.isButton, .isSelected] : .isButton)
            .accessibilityAction(.default, select)
    }
}
