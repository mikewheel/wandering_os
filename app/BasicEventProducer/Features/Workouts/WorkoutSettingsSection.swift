import SwiftUI

/// The Settings section for Apple Watch workouts: the switch for workouts,
/// the one for their routes, "Import now", what the last import did, and why
/// routes wait while privacy zones may be missing on the phone or the server
/// does not answer.
struct WorkoutSettingsSection: View {
    @Environment(AppSettings.self) private var settings
    @Environment(WorkoutImporter.self) private var workouts

    /// Shown while routes wait because the server could not be asked about their workouts.
    static let unansweredNotice =
        "Could not check for workouts deleted on the website. Routes wait until the server answers."

    var body: some View {
        Section {
            Toggle("Import Apple Watch workouts", isOn: Binding(
                get: { settings.importWorkouts },
                set: { on in Task { await workouts.setEnabled(on) } }
            ))
            .disabled(!workouts.isAvailable || workouts.isRequestingAccess)

            if !workouts.isAvailable {
                Text("Health data is not available on this device.")
                    .font(.caption).foregroundStyle(.secondary)
            }

            if settings.importWorkouts {
                Toggle("Include routes", isOn: Binding(
                    get: { settings.importWorkoutRoutes },
                    set: { on in Task { await workouts.setRoutesEnabled(on) } }
                ))
                .disabled(workouts.isRequestingAccess)

                Button {
                    Task { await workouts.importNew() }
                } label: {
                    Label("Import now", systemImage: "arrow.down.circle")
                }
                .disabled(workouts.isImporting)
            }

            if let summary = workouts.lastSummary {
                VStack(alignment: .leading, spacing: 2) {
                    Text(summary)
                    if workouts.routesWaitForZones {
                        Text(ZoneFilter.incompleteNotice)
                            .font(.caption).foregroundStyle(.secondary)
                    } else if workouts.routesWaitForServer {
                        Text(Self.unansweredNotice)
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    if let at = workouts.lastImportAt {
                        Text(at.formatted(date: .abbreviated, time: .shortened))
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
        } header: {
            Text("Apple Watch workouts")
        } footer: {
            Text("A workout the watch records during a trip joins the trip as a card with its kind, duration and distance. With routes on, the route of each workout added from then on joins the trip's line where the phone has no fixes of its own, with the privacy zones applied as to the phone's fixes. Routes turned on within a day of the import also cover the workouts it added when it was turned on. Turning either switch off cancels the routes not yet read. Workouts outside a trip stay on the phone. What the app may read is set in Settings → Privacy & Security → Health → Event Producer.")
        }
    }
}
