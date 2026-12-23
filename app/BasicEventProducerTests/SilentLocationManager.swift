import CoreLocation

/// Stands in for the phone's location manager: it has the permission that a
/// test gives it, and leaves every answer to the test.
final class SilentLocationManager: CLLocationManager {
    private let permission: CLAuthorizationStatus

    init(_ permission: CLAuthorizationStatus) {
        self.permission = permission
        super.init()
    }

    override var authorizationStatus: CLAuthorizationStatus { permission }
    override func requestLocation() {}
    override func requestWhenInUseAuthorization() {}
}
