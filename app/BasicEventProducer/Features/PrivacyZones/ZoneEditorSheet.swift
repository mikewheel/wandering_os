import SwiftUI
import CoreLocation

/// Create or edit a privacy zone: name, kind (home/lodging), and — for a
/// radius zone — its radius. Polygon zones show their boundary read-only
/// (radius is meaningless for them), and every zone shows where its in-zone
/// captures resolve to (the `maskTo` decoy) or that they drop.
struct ZoneEditorSheet: View {
    @Environment(\.dismiss) private var dismiss

    /// The zone being edited (nil = creating). Kept whole so saving an edit
    /// preserves server-minted fields this sheet doesn't surface (polygon,
    /// maskTo) instead of silently stripping them.
    private let existing: PrivacyZone?
    private let center: PrivacyZone.Center
    private let onSave: (PrivacyZone) -> Void

    @State private var name: String
    @State private var kind: PrivacyZone.Kind
    @State private var radiusM: Double

    /// New zone at a map coordinate.
    init(center: CLLocationCoordinate2D, onSave: @escaping (PrivacyZone) -> Void) {
        self.existing = nil
        self.center = PrivacyZone.Center(lat: center.latitude, lon: center.longitude)
        self.onSave = onSave
        _name = State(initialValue: "")
        _kind = State(initialValue: .home)
        _radiusM = State(initialValue: PrivacyZone.defaultRadiusM)
    }

    /// Edit an existing zone.
    init(zone: PrivacyZone, onSave: @escaping (PrivacyZone) -> Void) {
        self.existing = zone
        self.center = zone.center
        self.onSave = onSave
        _name = State(initialValue: zone.name)
        _kind = State(initialValue: zone.kind)
        _radiusM = State(initialValue: zone.radiusM)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("Zone") {
                    TextField("Name (e.g. West End flat)", text: $name)
                    Picker("Kind", selection: $kind) {
                        ForEach(PrivacyZone.Kind.allCases, id: \.self) { kind in
                            Label(kind.label, systemImage: kind.systemImage).tag(kind)
                        }
                    }
                }
                boundarySection
                inZoneSection
            }
            .navigationTitle(existing == nil ? "New zone" : "Edit zone")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { save() }
                        .disabled(name.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
        }
    }

    /// A polygon zone has no meaningful radius — show its boundary read-only.
    private var isPolygonBoundary: Bool { existing?.polygonCoordinates != nil }

    /// What in-zone captures do; a new zone (no `maskTo`) drops.
    private var behavior: PrivacyZone.InZoneBehavior {
        existing?.inZoneBehavior ?? .dropped
    }

    @ViewBuilder private var boundarySection: some View {
        Section {
            if isPolygonBoundary {
                LabeledContent("Boundary", value: "Custom area")
            } else {
                Slider(value: $radiusM, in: 100...2000, step: 50) {
                    Text("Radius")
                }
                LabeledContent("Radius", value: "\(Int(radiusM)) m")
            }
        } footer: {
            Text(String(format: "Center %.5f, %.5f", center.lat, center.lon))
        }
    }

    @ViewBuilder private var inZoneSection: some View {
        switch behavior {
        case .resolvesTo(let mask):
            Section {
                VStack(alignment: .leading, spacing: 2) {
                    Text(mask.name ?? "Decoy point")
                    Text(String(format: "%.5f, %.5f", mask.lat, mask.lon))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            } header: {
                Text("Resolves to")
            } footer: {
                Text("Captures inside this zone are relocated to this public decoy point instead of being dropped.")
            }
        case .dropped:
            Section {
                Text("Captures are never recorded")
            } header: {
                Text("Inside this zone")
            } footer: {
                Text("Location captures inside this zone are dropped on-device — the route gap is the feature.")
            }
        }
    }

    private func save() {
        let zone = PrivacyZone(id: existing?.id ?? UUID().uuidString,
                               name: name.trimmingCharacters(in: .whitespacesAndNewlines),
                               lat: center.lat,
                               lon: center.lon,
                               radiusM: radiusM,
                               kind: kind,
                               polygon: existing?.polygon,
                               maskTo: existing?.maskTo)
        onSave(zone)
        dismiss()
    }
}
