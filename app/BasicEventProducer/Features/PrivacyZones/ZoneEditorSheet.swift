import SwiftUI
import CoreLocation

/// Create or edit a privacy zone: its name and kind, its boundary (a circle
/// around the pin or a drawn shape), and what happens to positions inside it
/// (never recorded, or shown at a decoy). The map screen, `ZoneMapEditor`,
/// edits the same draft. The rules live in `ZoneDraft`, and each section's
/// footer lists the problems they find.
struct ZoneEditorSheet: View {
    @Environment(\.dismiss) private var dismiss

    /// The stored zones other than this one, for the decoy rule and the map.
    private let otherZones: [PrivacyZone]
    private let onSave: (PrivacyZone) -> Void
    /// The draft as the sheet opened, to tell whether anything changed. Held
    /// as state like `draft`: the list makes a new value of this view each
    /// time it redraws, as during a sync, and a new zone's draft gets a new
    /// id each time it is made.
    @State private var opened: ZoneDraft
    @State private var draft: ZoneDraft
    @State private var path: [ZoneMapEditor.Mode] = []
    @State private var confirmDiscard = false
    @State private var replacement: Replacement?

    /// What replaces a boundary set outside the app, once the owner confirms.
    private enum Replacement { case shape, circle }

    /// A new zone at a map coordinate.
    init(center: CLLocationCoordinate2D, otherZones: [PrivacyZone], onSave: @escaping (PrivacyZone) -> Void) {
        self.otherZones = otherZones
        self.onSave = onSave
        let start = ZoneDraft(newAt: PrivacyZone.Center(center))
        _opened = State(initialValue: start)
        _draft = State(initialValue: start)
    }

    /// An existing zone. `onSave` receives the edited zone.
    init(zone: PrivacyZone, otherZones: [PrivacyZone], onSave: @escaping (PrivacyZone) -> Void) {
        self.otherZones = otherZones.filter { $0.id != zone.id }
        self.onSave = onSave
        let start = ZoneDraft(editing: zone)
        _opened = State(initialValue: start)
        _draft = State(initialValue: start)
    }

    private var isEdited: Bool { draft != opened }
    private var issues: [ZoneIssue] { draft.issues(among: otherZones) }

    var body: some View {
        NavigationStack(path: $path) {
            Form {
                Section {
                    TextField("Name (e.g. West End flat)", text: $draft.name)
                    Picker("Kind", selection: $draft.kind) {
                        ForEach(PrivacyZone.Kind.allCases, id: \.self) { kind in
                            Label(kind.label, systemImage: kind.systemImage).tag(kind)
                        }
                    }
                } header: {
                    Text("Zone")
                } footer: {
                    footer(for: .name, otherwise: nil)
                }
                boundarySection
                insideSection
            }
            .navigationTitle(draft.original == nil ? "New zone" : "Edit zone")
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(for: ZoneMapEditor.Mode.self) { mode in
                ZoneMapEditor(draft: $draft, otherZones: otherZones, mode: mode)
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        if isEdited { confirmDiscard = true } else { dismiss() }
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        onSave(draft.zone)
                        dismiss()
                    }
                    .disabled(!draft.canSave(among: otherZones))
                }
            }
            .confirmationDialog("Discard changes?", isPresented: $confirmDiscard, titleVisibility: .visible) {
                Button("Discard changes", role: .destructive) { dismiss() }
            }
            .confirmationDialog("Replace this boundary?",
                                isPresented: Binding(get: { replacement != nil },
                                                     set: { if !$0 { replacement = nil } }),
                                titleVisibility: .visible,
                                presenting: replacement) { choice in
                Button(choice == .shape ? "Draw a new shape" : "Use a circle", role: .destructive) {
                    replace(with: choice)
                }
            } message: { _ in
                Text("The app cannot edit this boundary. Once the zone is saved, only the API can bring it back.")
            }
        }
        .interactiveDismissDisabled(isEdited)
    }

    // MARK: Sections

    @ViewBuilder private var boundarySection: some View {
        Section {
            switch draft.boundary {
            case .circle:
                Slider(value: $draft.radiusM, in: ZoneDraft.radiusRange, step: 50) {
                    Text("Radius")
                }
                .accessibilityValue("\(Int(draft.radiusM)) meters")
                LabeledContent("Radius", value: "\(Int(draft.radiusM)) m")
                NavigationLink("Move the pin or draw a shape", value: ZoneMapEditor.Mode.pin)
            case .drawn(let points):
                LabeledContent("Shape", value: ZoneDraft.pointCount(points.count))
                NavigationLink("Edit the shape", value: ZoneMapEditor.Mode.shape)
                Button("Use a circle instead") { draft.useCircle() }
            case .kept(let ring):
                LabeledContent("Shape", value: "\(ZoneDraft.pointCount(ring.count)), set outside the app")
                NavigationLink("View on map", value: ZoneMapEditor.Mode.pin)
                Button("Draw a new shape", role: .destructive) { replacement = .shape }
                Button("Use a circle instead", role: .destructive) { replacement = .circle }
            }
        } header: {
            Text("Boundary")
        } footer: {
            // What the server would refuse matters when no rule of the app
            // already explains why Save is off, as for a stored ring the app
            // cannot read.
            footer(for: .boundary,
                   otherwise: String(format: "Pin at %.5f, %.5f", draft.center.lat, draft.center.lon),
                   refusal: draft.blockingIssues(among: otherZones).isEmpty ? draft.zone.wireProblems : [])
        }
    }

    @ViewBuilder private var insideSection: some View {
        Section {
            if let decoy = draft.decoy {
                LabeledContent("Positions", value: "Shown at the decoy")
                TextField("Decoy name, seen only by you", text: $draft.decoyName)
                NavigationLink(String(format: "Decoy at %.5f, %.5f", decoy.lat, decoy.lon),
                               value: ZoneMapEditor.Mode.decoy)
                Button("Remove the decoy", role: .destructive) { draft.clearDecoy() }
            } else {
                LabeledContent("Positions", value: "Never recorded")
                NavigationLink("Choose a decoy point", value: ZoneMapEditor.Mode.decoy)
            }
        } header: {
            Text("Inside this zone")
        } footer: {
            footer(for: .decoy, otherwise: draft.decoy == nil
                   ? "Positions inside this zone never leave the phone, which leaves a gap in the route."
                   : "Positions inside this zone are uploaded, and pages and AI answers show the decoy, which is public, in their place. The decoy starts working about two minutes after the change has synced. Until then positions inside the zone are not recorded.")
        }
    }

    /// The section's problems in red, or `otherwise` when it has none. A
    /// footer shows only its first view, so the lines share a stack.
    private func footer(for subject: ZoneIssue.Subject, otherwise text: String?,
                        refusal: [String] = []) -> some View {
        let problems = issues.filter { $0.subject == subject }.map(\.message)
            + refusal.map { "The server would refuse this zone: \($0)." }
        return VStack(alignment: .leading, spacing: 4) {
            if problems.isEmpty {
                if let text { Text(text) }
            } else {
                ForEach(problems, id: \.self) { Text($0).foregroundStyle(.red) }
            }
        }
    }

    private func replace(with choice: Replacement) {
        switch choice {
        case .shape:
            draft.startShape()
            path.append(.shape)
        case .circle:
            draft.useCircle()
        }
        replacement = nil
    }
}
