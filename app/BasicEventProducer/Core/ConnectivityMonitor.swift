import Foundation
import Network
import Observation

/// Tracks whether the current network path is expensive (cellular / hotspot),
/// gating large-attachment sends behind the Wi-Fi-only setting (PRD §4.4).
@MainActor
@Observable
final class ConnectivityMonitor {
    private(set) var isExpensive = false

    @ObservationIgnored private let monitor = NWPathMonitor()

    init() {
        monitor.pathUpdateHandler = { [weak self] path in
            let expensive = path.isExpensive
            Task { @MainActor in self?.isExpensive = expensive }
        }
        monitor.start(queue: DispatchQueue(label: "dev.mbw.BasicEventProducer.connectivity"))
    }
}
