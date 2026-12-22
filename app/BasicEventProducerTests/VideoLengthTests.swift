import XCTest
@testable import BasicEventProducer

/// Clips can run up to one minute: the camera stops there, and a longer
/// library pick is refused before it is selected.
final class VideoLengthTests: XCTestCase {
    func testTheCameraStopsAtOneMinute() {
        XCTAssertEqual(VideoLength.maximum, 60)
    }

    func testClipsUpToAMinuteAreTaken() {
        for seconds in [0.5, 59.9, 60, 60.4] {
            XCTAssertNil(VideoLength.refusal(forDuration: seconds), "\(seconds) s")
        }
    }

    func testALongerLibraryClipIsRefusedWithItsLength() {
        XCTAssertEqual(VideoLength.refusal(forDuration: 75.2),
                       "This video runs 1:15. Videos can be up to a minute long; trim it in Photos and pick it again.")
        XCTAssertEqual(VideoLength.refusal(forDuration: 60.5),
                       "This video runs 1:01. Videos can be up to a minute long; trim it in Photos and pick it again.")
        XCTAssertEqual(VideoLength.refusal(forDuration: 3_725),
                       "This video runs 62:05. Videos can be up to a minute long; trim it in Photos and pick it again.")
    }

    func testAnUnreadableLengthIsNotRefused() {
        XCTAssertNil(VideoLength.refusal(forDuration: .nan))
        XCTAssertNil(VideoLength.refusal(forDuration: .infinity))
    }
}
