import WebKit
import XCTest
@testable import BasicEventProducer

/// The Blog tab shows the published page as friends see it, so a video on a
/// card plays in the card instead of taking over the screen. A pull to
/// refresh also asks the server about the active trip.
@MainActor
final class BlogWebViewTests: XCTestCase {
    func testVideosPlayInsideThePage() {
        XCTAssertTrue(BlogWebView.makeWebView().configuration.allowsInlineMediaPlayback)
    }

    func testAPullToRefreshRunsTheRefreshAction() {
        var refreshes = 0
        let coordinator = BlogWebView.Coordinator(url: URL(string: "https://blog.example.com/")!,
                                                  onRefresh: { refreshes += 1 })
        coordinator.refresh(UIRefreshControl())
        XCTAssertEqual(refreshes, 1)
    }
}
