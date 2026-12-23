import SwiftUI

/// "Include Location" toggle shared by the content-capture forms
/// (note/photo/audio/LLM). Defaults ON at each appearance — the owning view
/// declares `@State private var includeLocation = true` and passes the
/// binding. Acquisition + privacy live in `CaptureGeotagger` /
/// `CaptureLocationPolicy`.
struct IncludeLocationSection: View {
    @Environment(PrivacyZoneStore.self) private var zoneStore
    @Binding var isOn: Bool
    var footer = "Attaches your current position so this capture can appear on the map."

    var body: some View {
        Section {
            Toggle(isOn: $isOn) {
                Label("Include Location", systemImage: "location")
            }
        } footer: {
            Text(zoneStore.areKnown ? footer : ZoneFilter.incompleteNotice)
        }
    }
}
