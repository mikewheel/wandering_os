import SwiftUI
import CoreLocation

/// Create or edit a privacy zone: name, kind (home/lodging), radius.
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
                Section {
                    Slider(value: $radiusM, in: 100...2000, step: 50) {
                        Text("Radius")
                    }
                    LabeledContent("Radius", value: "\(Int(radiusM)) m")
                } footer: {
                    Text(String(format: "Center %.5f, %.5f", center.lat, center.lon))
                }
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
