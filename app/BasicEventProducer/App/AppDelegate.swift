import UIKit

/// What every launch starts, also one that iOS makes in the background, where
/// no screen appears and the app has only seconds. Nothing here waits.
@MainActor
struct LaunchWork {
    let workouts: WorkoutImporter
    let tracking: LocationStreamEngine
    let trips: TripManager
    let tripState: TripStateService

    /// Health comes first: it may have launched the app for a new workout, and
    /// reports it to an observer registered by now. Then tracking goes on,
    /// when it was on as the app stopped during a trip. The returned task ends
    /// with the server's answer about that trip.
    @discardableResult
    func begin() -> Task<Void, Never>? {
        workouts.startObserving()
        return tracking.restartAfterLaunch(during: trips, asking: tripState)
    }
}

/// Runs `LaunchWork`, and receives the launch iOS makes when attachment
/// uploads end while the app is suspended or not running. The uploader's
/// session, created at launch, then reports the results and sends the events.
final class AppDelegate: NSObject, UIApplicationDelegate {
    /// Set by `BasicEventProducerApp`, before iOS reports the launch.
    var launchWork: LaunchWork?

    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        launchWork?.begin()
        return true
    }

    func application(_ application: UIApplication,
                     handleEventsForBackgroundURLSession identifier: String,
                     completionHandler: @escaping () -> Void) {
        guard identifier == AttachmentUploader.sessionIdentifier else {
            completionHandler()
            return
        }
        AttachmentUploader.shared.handleBackgroundEvents(completion: completionHandler)
    }
}
