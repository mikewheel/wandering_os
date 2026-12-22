import WebKit
import XCTest
@testable import BasicEventProducer

/// The Blog tab shows the published page as friends see it, so a video on a
/// card plays in the card instead of taking over the screen.
@MainActor
final class BlogWebViewTests: XCTestCase {
    func testVideosPlayInsideThePage() {
        XCTAssertTrue(BlogWebView.makeWebView().configuration.allowsInlineMediaPlayback)
    }
}
