import UIKit

/// Receives the launch iOS makes when attachment uploads end while the app is
/// suspended or not running. The uploader's session, created at launch, then
/// reports the results and sends the events.
final class AppDelegate: NSObject, UIApplicationDelegate {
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
