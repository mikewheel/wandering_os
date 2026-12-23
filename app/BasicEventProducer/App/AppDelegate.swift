import UIKit

/// Runs the app's work at launch, and receives the launch iOS makes when
/// attachment uploads end while the app is suspended or not running. The
/// uploader's session, created at launch, then reports the results and sends
/// the events.
final class AppDelegate: NSObject, UIApplicationDelegate {
    /// Runs at every launch, also one in the background, where no screen
    /// appears. Set by `BasicEventProducerApp`.
    var onLaunch: () -> Void = {}

    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        onLaunch()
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
