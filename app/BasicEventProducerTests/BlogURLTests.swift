import XCTest
@testable import BasicEventProducer

/// The Blog tab must select the active trip via the viewer's `?trip=` query
/// parameter. The site publishes no per-trip index.html, so a path URL
/// (`/trips/<id>/`) comes back as an S3 error from CloudFront — the query
/// form is the only shape the deployed viewer understands.
final class BlogURLTests: XCTestCase {
    private let base = URL(string: "https://blog.example.com")!
    private let trip = TripRecord(id: UUID(uuidString: "ABCDEF01-2345-6789-ABCD-EF0123456789")!, name: "Kyoto",
                                  startedAt: Date(timeIntervalSince1970: 1_000), publishWhileLive: true)

    func testNilBaseYieldsNil() {
        XCTAssertNil(BlogURL.target(base: nil, activeTrip: trip, token: "t"))
    }

    func testSiteIndexWhenNoActiveTrip() {
        let url = BlogURL.target(base: base, activeTrip: nil, token: "")
        XCTAssertEqual(url?.absoluteString, "https://blog.example.com/")
    }

    func testActiveTripSelectedViaQueryParameter() {
        let url = BlogURL.target(base: base, activeTrip: trip, token: "")
        XCTAssertEqual(
            url?.absoluteString,
            "https://blog.example.com/?trip=trips/abcdef01-2345-6789-abcd-ef0123456789"
        )
    }

    func testTokenRidesAlongAfterTrip() {
        let url = BlogURL.target(base: base, activeTrip: trip, token: "secret")
        XCTAssertEqual(
            url?.absoluteString,
            "https://blog.example.com/?trip=trips/abcdef01-2345-6789-abcd-ef0123456789&token=secret"
        )
    }

    func testTokenOnlyWhenNoActiveTrip() {
        let url = BlogURL.target(base: base, activeTrip: nil, token: "secret")
        XCTAssertEqual(url?.absoluteString, "https://blog.example.com/?token=secret")
    }

    func testTrailingSlashesOnBaseAreNormalized() {
        let messy = URL(string: "https://blog.example.com///")!
        let url = BlogURL.target(base: messy, activeTrip: trip, token: "")
        XCTAssertEqual(
            url?.absoluteString,
            "https://blog.example.com/?trip=trips/abcdef01-2345-6789-abcd-ef0123456789"
        )
    }

    func testNeverBuildsTripPathURL() {
        let url = BlogURL.target(base: base, activeTrip: trip, token: "secret")
        XCTAssertFalse(url!.path().contains("trips"), "trip must be a query param, not a path — no per-trip index.html exists")
    }
}
