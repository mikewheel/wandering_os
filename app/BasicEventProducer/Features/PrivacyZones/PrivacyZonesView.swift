import SwiftUI
import MapKit

/// Privacy-zone management (Settings → Privacy zones): long-press the map to
/// drop a zone, list/edit/delete existing ones, and see sync state (PRD §4.6).
struct PrivacyZonesView: View {
    @Environment(PrivacyZoneStore.self) private var zoneStore
    @Environment(LocationService.self) private var location

    @State private var draftCenter: CLLocationCoordinate2D?
    @State private var editingZone: PrivacyZone?

    var body: some View {
        List {
            if let gap = zoneStore.gap { gapSection(gap) }

            Section {
                zoneMap
                    .frame(height: 320)
                    .listRowInsets(EdgeInsets())
            } footer: {
                Text("Long-press the map to create a zone, and tap a zone below to change its boundary or decoy. Inside a zone without a decoy, positions are never saved, which leaves a gap in the route, and other captures are saved without a location. A zone with a decoy uploads them once the server has had the zone for two minutes, and pages and AI answers show the decoy in their place.")
            }

            Section("Zones") {
                if zoneStore.zones.isEmpty {
                    Text(zoneStore.areKnown ? "No zones yet. Add your home first." : "No zones on this phone.")
                        .foregroundStyle(.secondary)
                } else {
                    ForEach(zoneStore.zones) { zone in
                        Button { editingZone = zone } label: {
                            HStack(spacing: 12) {
                                Image(systemName: zone.kind.systemImage)
                                    .foregroundStyle(.tint)
                                    .frame(width: 26)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(zone.name).foregroundStyle(.primary)
                                    Text("\(zone.kind.label) · \(ZoneDraft(editing: zone).boundarySummary)")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                    // Redrawn every 15 s, so the wait for a decoy clears without a tap.
                                    TimelineView(.periodic(from: .now, by: 15)) { _ in
                                        statusLine(for: zone)
                                    }
                                }
                            }
                        }
                    }
                    .onDelete { offsets in
                        for index in offsets { zoneStore.remove(zoneStore.zones[index]) }
                    }
                }
            }

            Section {
                Button("Sync now") { Task { await zoneStore.sync() } }
                    .disabled(zoneStore.zonesURL == nil || zoneStore.isSyncing)
            } footer: {
                // A footer shows only its first view, so the lines share a stack.
                VStack(alignment: .leading, spacing: 4) { syncFooter }
            }
        }
        .navigationTitle("Privacy zones")
        .navigationBarTitleDisplayMode(.inline)
        .sheet(item: $draftCenter) { center in
            ZoneEditorSheet(center: center, otherZones: zoneStore.zones) { zone in zoneStore.add(zone) }
        }
        .sheet(item: $editingZone) { zone in
            ZoneEditorSheet(zone: zone, otherZones: zoneStore.zones) { edited in
                zoneStore.update(edited, openedWith: zone)
            }
        }
    }

    /// What the phone may lack, and the button that ends the wait once the
    /// owner has checked the list.
    private func gapSection(_ gap: PrivacyZoneStore.Gap) -> some View {
        Section {
            Label(gap.explanation, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
            if case .lost = gap {
                Button("The list is complete") { zoneStore.confirmList() }
            }
        } footer: {
            Text("Until then location tracking stays off, and captures are saved without a place. Turn tracking on again afterwards.")
        }
    }

    /// A second line under a zone: the first problem the app's rules find,
    /// the wait before a decoy works, or the decoy.
    @ViewBuilder private func statusLine(for zone: PrivacyZone) -> some View {
        if let issue = zone.issues(among: zoneStore.zones).first {
            Text(issue.message)
                .font(.caption)
                .foregroundStyle(.red)
        } else if zoneStore.filter.holdsBack(zone) {
            Text("Positions here are not recorded until two minutes after the decoy has synced")
                .font(.caption)
                .foregroundStyle(.secondary)
        } else if let decoy = zone.maskTo {
            Text(decoy.name.map { "Decoy: \($0)" } ?? String(format: "Decoy at %.5f, %.5f", decoy.lat, decoy.lon))
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }

    private var zoneMap: some View {
        MapReader { proxy in
            Map(initialPosition: initialPosition) {
                ForEach(zoneStore.zones) { zone in
                    let coordinate = CLLocationCoordinate2D(latitude: zone.center.lat,
                                                            longitude: zone.center.lon)
                    // Draw the enforced boundary: the polygon ring when present
                    // (it replaces the circle in ZoneFilter.pointInZone), else
                    // the radius circle — so the map matches what gets scrubbed.
                    if let boundary = zone.polygonCoordinates {
                        MapPolygon(coordinates: boundary)
                            .foregroundStyle(.red.opacity(0.18))
                            .stroke(.red.opacity(0.6), lineWidth: 1.5)
                    } else {
                        MapCircle(center: coordinate, radius: zone.radiusM)
                            .foregroundStyle(.red.opacity(0.18))
                            .stroke(.red.opacity(0.6), lineWidth: 1.5)
                    }
                    Marker(zone.name, systemImage: zone.kind.systemImage, coordinate: coordinate)
                        .tint(.red)
                    // Decoy dot: where masked captures resolve to (maskTo),
                    // shown relative to the boundary. Drop zones have none.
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
            }
            .gesture(
                LongPressGesture(minimumDuration: 0.4)
                    .sequenced(before: DragGesture(minimumDistance: 0, coordinateSpace: .local))
                    .onEnded { value in
                        guard case .second(true, let drag) = value,
                              let point = drag?.location,
                              let coordinate = proxy.convert(point, from: .local) else { return }
                        draftCenter = coordinate
                    }
            )
        }
    }

    private var initialPosition: MapCameraPosition {
        if let zone = zoneStore.zones.first {
            return .region(MKCoordinateRegion(
                center: CLLocationCoordinate2D(latitude: zone.center.lat, longitude: zone.center.lon),
                latitudinalMeters: zone.radiusM * 6, longitudinalMeters: zone.radiusM * 6))
        }
        if let fix = location.latest {
            return .region(MKCoordinateRegion(center: fix.coordinate,
                                              latitudinalMeters: 3000, longitudinalMeters: 3000))
        }
        return .automatic
    }

    @ViewBuilder private var syncFooter: some View {
        if zoneStore.pendingChangeCount > 0 {
            Text(zoneStore.pendingChangeCount == 1
                 ? "1 change waiting to sync. It already applies on this phone."
                 : "\(zoneStore.pendingChangeCount) changes waiting to sync. They already apply on this phone.")
        }
        if zoneStore.zonesURL == nil {
            Text("Set a produce endpoint to sync zones to the server (PUT /v1/privacy-zones).")
        } else if let error = zoneStore.lastSyncError {
            Text("Sync failed: \(error)")
        } else if let synced = zoneStore.lastSyncedAt {
            Text("Synced \(synced.formatted(date: .omitted, time: .standard))")
        } else {
            Text("Zones sync as a full list with the owner token.")
        }
    }
}

extension PrivacyZoneStore.Gap {
    /// What happened to the zones, and what has to happen before the phone
    /// counts them as complete.
    var explanation: String {
        let cause = "This phone could not read all of its privacy zones."
        switch self {
        case .unread:
            return cause + " They are back once a sync has brought every zone. If this message stays after a sync, update the app."
        case .lost(let changes) where changes.isEmpty:
            return cause + " Some may be missing from the list below. Add them again, then tap “The list is complete”."
        case .lost(let changes):
            let names = changes.map { $0.name ?? "a new zone" }.joined(separator: ", ")
            return cause + " Changes that had not synced are lost: \(names). Make them again, add any other zone that is missing from the list below, then tap “The list is complete”."
        }
    }
}

/// Lets `CLLocationCoordinate2D` drive a `.sheet(item:)`.
extension CLLocationCoordinate2D: @retroactive Identifiable {
    public var id: String { "\(latitude),\(longitude)" }
}
