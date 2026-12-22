import AVFoundation
import UIKit
import XCTest
@testable import BasicEventProducer

/// Clips can run up to one minute: the camera stops there, and a longer
/// library pick is refused before it is selected.
final class VideoLengthTests: XCTestCase {
    @MainActor
    func testTheCameraStopsAtOneMinute() {
        // The camera source itself is missing on a simulator, so the picker reads from the library here.
        let picker = UIImagePickerController()
        CameraPicker.configure(picker, allowsMovies: true)
        XCTAssertEqual(picker.videoMaximumDuration, 60)
        XCTAssertEqual(picker.mediaTypes.sorted(), ["public.image", "public.movie"])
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

    /// The check the capture screen runs on a library pick reads the length from the file.
    func testAPickedClipIsCheckedByItsLength() async throws {
        let long = try await Self.makeClip(seconds: 75)
        let short = try await Self.makeClip(seconds: 30)
        defer { for url in [long, short] { try? FileManager.default.removeItem(at: url) } }
        let refusal = await VideoLength.refusal(forClipAt: long)
        XCTAssertEqual(refusal,
                       "This video runs 1:15. Videos can be up to a minute long; trim it in Photos and pick it again.")
        let accepted = await VideoLength.refusal(forClipAt: short)
        XCTAssertNil(accepted)
    }

    /// A silent clip of `seconds` with two frames, the second one 0.5 s before the end.
    private static func makeClip(seconds: Double) async throws -> URL {
        let url = URL.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).mov")
        let writer = try AVAssetWriter(outputURL: url, fileType: .mov)
        let side = 128
        let video = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: side, AVVideoHeightKey: side,
        ])
        let frames = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: video, sourcePixelBufferAttributes: nil)
        writer.add(video)
        XCTAssertTrue(writer.startWriting())
        writer.startSession(atSourceTime: .zero)

        var created: CVPixelBuffer?
        CVPixelBufferCreate(nil, side, side, kCVPixelFormatType_32BGRA, nil, &created)
        let buffer = try XCTUnwrap(created)
        for time in [0, seconds - 0.5] {
            while !video.isReadyForMoreMediaData { try await Task.sleep(for: .milliseconds(5)) }
            XCTAssertTrue(frames.append(buffer, withPresentationTime: CMTime(seconds: time, preferredTimescale: 600)))
        }
        video.markAsFinished()
        writer.endSession(atSourceTime: CMTime(seconds: seconds, preferredTimescale: 600))
        await writer.finishWriting()
        XCTAssertEqual(writer.status, .completed, String(describing: writer.error))
        return url
    }
}
