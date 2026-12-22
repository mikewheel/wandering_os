import AVFoundation
import UIKit
import XCTest
@testable import BasicEventProducer

/// Videos prepared for upload: Optimized gives a file every browser plays,
/// with nothing from the phone in it but the picture, the sound and a poster.
final class VideoOptimizerTests: XCTestCase {
    private static let place = "+35.6586+139.7454+040.000/"
    private static let model = "iPhone 12 Pro"
    private static let software = "Test OS 26.5"
    private static let created = "2023-09-14T10:23:45+0900"
    /// Bytes of the place, device and date the source carries.
    private static let traces = ["+35.6586", "139.7454", model, software, "2023-09-14"]

    func testOptimizedVideosAreH264AndAACInMPEG4() async throws {
        let output = try await VideoOptimizer.optimized(from: try await Self.makeClip(codec: .hevc))
        XCTAssertEqual(output.pathExtension, "mp4")
        let brands = try Self.fileTypeBrands(of: Data(contentsOf: output))
        XCTAssertFalse(brands.contains("qt  "), "an MPEG-4 file, not QuickTime: \(brands)")
        XCTAssertTrue(brands.contains("isom"), "compatible with ISO MPEG-4 players: \(brands)")

        let asset = AVURLAsset(url: output)
        let video = try await XCTUnwrapAsync(try await asset.loadTracks(withMediaType: .video).first)
        let videoFormat = try await XCTUnwrapAsync(try await video.load(.formatDescriptions).first)
        XCTAssertEqual(CMFormatDescriptionGetMediaSubType(videoFormat), kCMVideoCodecType_H264)
        let audio = try await XCTUnwrapAsync(try await asset.loadTracks(withMediaType: .audio).first)
        let audioFormat = try await XCTUnwrapAsync(try await audio.load(.formatDescriptions).first)
        XCTAssertEqual(CMFormatDescriptionGetMediaSubType(audioFormat), kAudioFormatMPEG4AAC)
    }

    func testOptimizedVideosCarryCoverArtAndNothingFromThePhone() async throws {
        let source = try await Self.makeClip(codec: .hevc)
        let before = await MediaOrigin(videoAt: source)
        XCTAssertNotNil(before.place, "the source has a place to remove")
        let sourceBytes = try Data(contentsOf: source)
        for trace in Self.traces {
            XCTAssertNotNil(sourceBytes.range(of: Data(trace.utf8)), "\(trace) is in the source")
        }

        let output = try await VideoOptimizer.optimized(from: source)
        let metadata = try await AVURLAsset(url: output).load(.metadata)
        let covers = AVMetadataItem.metadataItems(from: metadata, filteredByIdentifier: .iTunesMetadataCoverArt)
        let cover = try XCTUnwrap(covers.first)
        let jpeg = try await XCTUnwrapAsync(try await cover.load(.dataValue))
        XCTAssertNotNil(UIImage(data: jpeg), "the poster is an image")
        XCTAssertEqual(metadata.count, covers.count, "the cover art is the only metadata")

        let after = await MediaOrigin(videoAt: output)
        XCTAssertNil(after.place)
        let bytes = try Data(contentsOf: output)
        XCTAssertNotNil(bytes.range(of: Data("covr".utf8)),
                        "an iTunes covr item, the form the publisher's media cleaner reads as a poster")
        try Self.assertNoTraces(in: output)
    }

    /// With no item to write, the export would keep the source's creation date.
    func testAClipWithNoCoverFrameCarriesNothingFromThePhone() async throws {
        let noCover: [(AVAsset) async throws -> AVMetadataItem?] = [
            { _ in nil },
            { _ in throw AVError(.decodeFailed) },
        ]
        for cover in noCover {
            let output = try await VideoOptimizer.optimized(from: try await Self.makeClip(codec: .hevc), cover: cover)
            let metadata = try await AVURLAsset(url: output).load(.metadata)
            XCTAssertEqual(metadata.compactMap(\.identifier), [.iTunesMetadataEncodingTool], "only the tag naming the app")
            try Self.assertNoTraces(in: output)
        }
    }

    func testAFailedConversionSaysWhy() {
        for error: Error in [AVError(.decodeFailed), AVError(.fileFormatNotRecognized), CocoaError(.featureUnsupported)] {
            XCTAssertEqual(VideoOptimizer.failureMessage(for: error),
                           "Not sent: this video couldn't be converted to MP4. "
                           + "Set Media quality to Original in Settings to send it as recorded.")
        }
        // Original would not help with these, and it sends the phone's details.
        for error: Error in [AVError(.diskFull), AVError(.operationInterrupted)] {
            let message = VideoOptimizer.failureMessage(for: error)
            XCTAssertFalse(message.contains("Original"), message)
            XCTAssertTrue(message.contains(error.localizedDescription), message)
        }
    }

    /// An Original video from the library whose place must not be sent loses only its place.
    func testRemovingThePlaceKeepsTheDeviceDetails() async throws {
        let stripped = try await VideoMetadata.removingPlace(from: try await Self.makeClip())
        let origin = await MediaOrigin(videoAt: stripped)
        XCTAssertNil(origin.place)
        let metadata = try await AVURLAsset(url: stripped).load(.metadata)
        let models = AVMetadataItem.metadataItems(from: metadata, filteredByIdentifier: .quickTimeMetadataModel)
        let model = try await XCTUnwrapAsync(try await models.first?.load(.stringValue))
        XCTAssertEqual(model, Self.model)
    }

    private static func assertNoTraces(in output: URL, file: StaticString = #filePath, line: UInt = #line) throws {
        let bytes = try Data(contentsOf: output)
        for trace in traces {
            XCTAssertNil(bytes.range(of: Data(trace.utf8)), "\(trace) is gone from the file", file: file, line: line)
        }
    }

    // MARK: A clip like the camera's

    /// One second of 320×240 video and AAC sound in a QuickTime movie, with the
    /// place, make, model, software and creation date an iPhone writes. iPhones record HEVC.
    private static func makeClip(codec: AVVideoCodecType = .h264) async throws -> URL {
        let url = URL.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).mov")
        let writer = try AVAssetWriter(outputURL: url, fileType: .mov)
        writer.metadata = [
            (AVMetadataIdentifier.quickTimeMetadataLocationISO6709, place),
            (.quickTimeMetadataMake, "Apple"),
            (.quickTimeMetadataModel, model),
            (.quickTimeMetadataSoftware, software),
            (.quickTimeMetadataCreationDate, created),
        ].map { identifier, value in
            let item = AVMutableMetadataItem()
            item.identifier = identifier
            item.dataType = kCMMetadataBaseDataType_UTF8 as String
            item.value = value as NSString
            return item
        }

        let width = 320, height = 240, framesPerSecond = 10
        let video = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: codec, AVVideoWidthKey: width, AVVideoHeightKey: height,
        ])
        let frames = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: video, sourcePixelBufferAttributes: nil)
        let sampleRate = 44_100
        let audio = AVAssetWriterInput(mediaType: .audio, outputSettings: [
            AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: sampleRate, AVNumberOfChannelsKey: 1,
        ])
        writer.add(video)
        writer.add(audio)
        XCTAssertTrue(writer.startWriting())
        writer.startSession(atSourceTime: .zero)

        // A tenth of a second of each per step, fed as the inputs are ready, so the writer can interleave them.
        let chunk = sampleRate / framesPerSecond
        var frame = 0, sound = 0
        while frame < framesPerSecond || sound < framesPerSecond {
            var appended = false
            if frame < framesPerSecond, video.isReadyForMoreMediaData {
                let buffer = try pixelBuffer(width: width, height: height, shade: UInt8(40 + frame * 20))
                XCTAssertTrue(frames.append(buffer, withPresentationTime: CMTime(value: Int64(frame),
                                                                                  timescale: Int32(framesPerSecond))))
                frame += 1
                appended = true
            }
            if sound < framesPerSecond, audio.isReadyForMoreMediaData {
                XCTAssertTrue(audio.append(try tone(from: sound * chunk, frames: chunk, sampleRate: sampleRate)))
                sound += 1
                appended = true
            }
            if !appended { try await Task.sleep(for: .milliseconds(5)) }
        }
        video.markAsFinished()
        audio.markAsFinished()
        await writer.finishWriting()
        XCTAssertEqual(writer.status, .completed, String(describing: writer.error))
        return url
    }

    /// The major and compatible brands in the leading `ftyp` box.
    private static func fileTypeBrands(of bytes: Data) -> [String] {
        let bytes = [UInt8](bytes)
        XCTAssertEqual(String(decoding: bytes[4..<8], as: UTF8.self), "ftyp")
        let size = Int(bytes[0..<4].reduce(UInt32(0)) { $0 << 8 | UInt32($1) })
        let brandOffsets = [8] + Array(stride(from: 16, to: size, by: 4))   // 12..<16 is the minor version
        return brandOffsets.map { String(decoding: bytes[$0..<$0 + 4], as: UTF8.self) }
    }

    private static func pixelBuffer(width: Int, height: Int, shade: UInt8) throws -> CVPixelBuffer {
        var created: CVPixelBuffer?
        CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_32BGRA, nil, &created)
        let buffer = try XCTUnwrap(created)
        CVPixelBufferLockBaseAddress(buffer, [])
        memset(CVPixelBufferGetBaseAddress(buffer), Int32(shade), CVPixelBufferGetDataSize(buffer))
        CVPixelBufferUnlockBaseAddress(buffer, [])
        return buffer
    }

    /// `frames` samples of a 440 Hz tone, starting at sample `start`.
    private static func tone(from start: Int, frames: Int, sampleRate: Int) throws -> CMSampleBuffer {
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: Double(sampleRate), channels: 1))
        let pcm = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames)))
        pcm.frameLength = AVAudioFrameCount(frames)
        let samples = try XCTUnwrap(pcm.floatChannelData?[0])
        for index in 0..<frames {
            samples[index] = 0.2 * sin(2 * .pi * 440 * Float(start + index) / Float(sampleRate))
        }
        var description: CMAudioFormatDescription?
        XCTAssertEqual(CMAudioFormatDescriptionCreate(allocator: nil, asbd: format.streamDescription, layoutSize: 0,
                                                      layout: nil, magicCookieSize: 0, magicCookie: nil,
                                                      extensions: nil, formatDescriptionOut: &description), noErr)
        var timing = CMSampleTimingInfo(duration: CMTime(value: 1, timescale: CMTimeScale(sampleRate)),
                                        presentationTimeStamp: CMTime(value: CMTimeValue(start),
                                                                      timescale: CMTimeScale(sampleRate)),
                                        decodeTimeStamp: .invalid)
        var sample: CMSampleBuffer?
        XCTAssertEqual(CMSampleBufferCreate(allocator: nil, dataBuffer: nil, dataReady: false,
                                            makeDataReadyCallback: nil, refcon: nil, formatDescription: description,
                                            sampleCount: CMItemCount(frames), sampleTimingEntryCount: 1,
                                            sampleTimingArray: &timing, sampleSizeEntryCount: 0,
                                            sampleSizeArray: nil, sampleBufferOut: &sample), noErr)
        let buffer = try XCTUnwrap(sample)
        XCTAssertEqual(CMSampleBufferSetDataBufferFromAudioBufferList(buffer, blockBufferAllocator: nil,
                                                                      blockBufferMemoryAllocator: nil, flags: 0,
                                                                      bufferList: pcm.audioBufferList), noErr)
        return buffer
    }
}

/// `XCTUnwrap` for a value an `await` produced.
private func XCTUnwrapAsync<T>(_ value: @autoclosure () async throws -> T?,
                               file: StaticString = #filePath, line: UInt = #line) async throws -> T {
    let resolved = try await value()
    return try XCTUnwrap(resolved, file: file, line: line)
}
