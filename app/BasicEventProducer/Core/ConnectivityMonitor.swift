import Foundation
import Network
import Observation

/// Tracks whether the phone is online and whether the path is expensive
/// (cellular or hotspot), and reports when either gets better.
@MainActor
@Observable
final class ConnectivityMonitor {
    /// Offline until the system reports the first path, moments after launch.
    private(set) var status = NetworkStatus(isOnline: false, isExpensive: false)

    /// Called when uploads that could not run before may run now.
    @ObservationIgnored var onImprovement: (() -> Void)?

    @ObservationIgnored private let monitor = NWPathMonitor()

    init() {
        monitor.pathUpdateHandler = { [weak self] path in
            let status = NetworkStatus(isOnline: path.status != .unsatisfied, isExpensive: path.isExpensive)
            Task { @MainActor in self?.update(status) }
        }
        monitor.start(queue: DispatchQueue(label: "dev.mbw.BasicEventProducer.connectivity"))
    }

    private func update(_ new: NetworkStatus) {
        let previous = status
        status = new
        if new.isImprovement(on: previous) { onImprovement?() }
    }
}
