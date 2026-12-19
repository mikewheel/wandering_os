import Foundation

/// The network as it matters to uploads.
struct NetworkStatus: Equatable, Sendable {
    var isOnline: Bool
    /// Cellular or a personal hotspot.
    var isExpensive: Bool

    /// True when uploads that could not run before may run now.
    func isImprovement(on previous: NetworkStatus) -> Bool {
        guard isOnline else { return false }
        return !previous.isOnline || (previous.isExpensive && !isExpensive)
    }
}

/// Chooses which unsent events an automatic pass sends and when the next pass
/// runs. Pure logic, covered by `ResendPolicyTests`.
struct ResendPolicy {
    /// The parts of an unsent event that decide whether it may go out.
    struct Item {
        let id: UUID
        let createdAt: Date
        var attemptCount = 0
        /// The server refused it for good; only a tap sends it again.
        var isRejected = false
        var attachmentBytes: Int?
        /// End of the event's own backoff.
        var notBefore: Date?
    }

    /// Attachments above this wait for Wi-Fi when the setting is on.
    static let wifiOnlyThresholdBytes = 2 * 1024 * 1024
    /// Shortest gap between two automatic passes.
    static let minimumInterval: TimeInterval = 1

    var autoSend: Bool
    var hasEndpoint: Bool
    var network: NetworkStatus
    var wifiOnlyLargeAttachments: Bool
    /// End of the wait that follows a pass stopped by the network or the server.
    var pausedUntil: Date?

    /// Ids to send now. Events that failed least go first, so one that always
    /// fails cannot hold up the rest.
    func due(_ items: [Item], now: Date) -> [UUID] {
        items
            .filter { isEligible($0) && readyAt($0, now: now) <= now }
            .sorted { ($0.attemptCount, $0.createdAt) < ($1.attemptCount, $1.createdAt) }
            .map(\.id)
    }

    /// When the next pass has something to send; nil while only a tap, a
    /// setting or the network can change that.
    func nextPass(_ items: [Item], now: Date) -> Date? {
        guard let earliest = items.filter(isEligible).map({ readyAt($0, now: now) }).min() else { return nil }
        return max(earliest, now.addingTimeInterval(Self.minimumInterval))
    }

    func waitsForWiFi(attachmentBytes: Int?) -> Bool {
        wifiOnlyLargeAttachments && network.isExpensive
            && (attachmentBytes ?? 0) > Self.wifiOnlyThresholdBytes
    }

    private func isEligible(_ item: Item) -> Bool {
        autoSend && hasEndpoint && network.isOnline && !item.isRejected
            && !waitsForWiFi(attachmentBytes: item.attachmentBytes)
    }

    private func readyAt(_ item: Item, now: Date) -> Date {
        max(item.notBefore ?? now, pausedUntil ?? now)
    }
}
