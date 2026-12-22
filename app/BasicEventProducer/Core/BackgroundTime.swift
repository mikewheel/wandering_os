import UIKit

/// Time to finish a send after the user leaves the app. iOS allows about 30 s
/// and then suspends the app, whether or not the work has ended.
@MainActor
final class BackgroundTime {
    /// The two `UIApplication` calls behind a background task, replaced in
    /// `BackgroundTimeTests`.
    struct Host {
        var begin: @MainActor (_ name: String, _ onExpiry: @escaping @MainActor @Sendable () -> Void)
            -> UIBackgroundTaskIdentifier
        var end: @MainActor (UIBackgroundTaskIdentifier) -> Void

        static var application: Host {
            Host(begin: { UIApplication.shared.beginBackgroundTask(withName: $0, expirationHandler: $1) },
                 end: { UIApplication.shared.endBackgroundTask($0) })
        }
    }

    private let host: Host
    private var id = UIBackgroundTaskIdentifier.invalid

    private init(host: Host) { self.host = host }

    /// Keeps the app running until `work` ends or iOS calls time. The returned
    /// task ends with `work`.
    @discardableResult
    static func cover(_ name: String, _ work: Task<Void, Never>, host: Host = .application) -> Task<Void, Never> {
        let time = BackgroundTime(host: host)
        time.id = host.begin(name) { time.end() }
        return Task {
            await work.value
            time.end()
        }
    }

    /// iOS ends an app whose background task outlives its time, and a task
    /// may be ended once.
    private func end() {
        guard id != .invalid else { return }
        host.end(id)
        id = .invalid
    }
}
