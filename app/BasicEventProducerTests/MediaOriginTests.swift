import AVFoundation
import ImageIO
import UniformTypeIdentifiers
import XCTest
@testable import BasicEventProducer

/// Reading the date and place stored in a photo or video.
final class MediaOriginTests: XCTestCase {
    private let boston = TimeZone(identifier: "America/New_York")!

    private func date(_ iso: String) -> Date { ISO8601DateFormatter().date(from: iso)! }

    private func properties(date: String?, offset: String? = nil, gps: [CFString: Any]? = nil) -> [CFString: Any] {
        var exif: [CFString: Any] = [:]
        exif[kCGImagePropertyExifDateTimeOriginal] = date
        exif[kCGImagePropertyExifOffsetTimeOriginal] = offset
        var all: [CFString: Any] = [kCGImagePropertyExifDictionary: exif]
        all[kCGImagePropertyGPSDictionary] = gps
        return all
    }

    // MARK: Image dates

    func testImageDateUsesItsOwnOffset() {
        let origin = MediaOrigin(imageProperties: properties(date: "2023:09:14 10:23:45", offset: "+09:00"),
                                 timeZone: boston)
        XCTAssertEqual(origin.takenAt, date("2023-09-14T01:23:45Z"))
        XCTAssertEqual(origin.tzOffsetMin, 540)
    }

    func testImageDateWithoutOffsetUsesThePhonesZoneOnThatDay() {
        let summer = MediaOrigin(imageProperties: properties(date: "2023:07:04 12:00:00"), timeZone: boston)
        XCTAssertEqual(summer.takenAt, date("2023-07-04T16:00:00Z"))
        XCTAssertEqual(summer.tzOffsetMin, -240)
        let winter = MediaOrigin(imageProperties: properties(date: "2023:01:04 12:00:00"), timeZone: boston)
        XCTAssertEqual(winter.tzOffsetMin, -300)
    }

    func testUnusableOffsetFallsBackToThePhonesZone() {
        for offset in ["", "   :  ", "+99:00", "local"] {
            let origin = MediaOrigin(imageProperties: properties(date: "2023:07:04 12:00:00", offset: offset),
                                     timeZone: boston)
            XCTAssertEqual(origin.tzOffsetMin, -240, offset)
        }
    }

    func testMissingOrBlankDatesAreNil() {
        for raw in [nil, "", "0000:00:00 00:00:00", "    :  :     :  :  ", "2023:02:30 10:00:00"] {
            let origin = MediaOrigin(imageProperties: properties(date: raw), timeZone: boston)
            XCTAssertNil(origin.takenAt, raw ?? "nil")
            XCTAssertNil(origin.tzOffsetMin)
        }
        XCTAssertEqual(MediaOrigin(imageProperties: [:], timeZone: boston), MediaOrigin())
    }

    // MARK: Image places

    func testImagePlaceAppliesHemispheresAndSeaLevel() throws {
        let origin = MediaOrigin(imageProperties: properties(date: nil, gps: [
            kCGImagePropertyGPSLatitude: 33.8568, kCGImagePropertyGPSLatitudeRef: "S",
            kCGImagePropertyGPSLongitude: 70.2153, kCGImagePropertyGPSLongitudeRef: "W",
            kCGImagePropertyGPSAltitude: 12.5, kCGImagePropertyGPSAltitudeRef: 1,
            kCGImagePropertyGPSHPositioningError: 4.5,
        ]), timeZone: boston)
        XCTAssertEqual(origin.place, .init(latitude: -33.8568, longitude: -70.2153,
                                           altitude: -12.5, horizontalAccuracy: 4.5))
    }

    func testIncompleteOrImpossiblePlacesAreNil() {
        let cases: [[CFString: Any]] = [
            [kCGImagePropertyGPSLatitude: 35.0],
            [kCGImagePropertyGPSLatitude: 95.0, kCGImagePropertyGPSLongitude: 10.0],
            [kCGImagePropertyGPSLatitude: 0.0, kCGImagePropertyGPSLongitude: 0.0],
        ]
        for gps in cases {
            XCTAssertNil(MediaOrigin(imageProperties: properties(date: nil, gps: gps), timeZone: boston).place)
        }
    }

    func testReadsAnEncodedJPEG() throws {
        let origin = MediaOrigin(imageData: try makeJPEG(side: 2), timeZone: boston)
        XCTAssertEqual(origin.takenAt, date("2023-09-14T01:23:45Z"))
        XCTAssertEqual(origin.tzOffsetMin, 540)
        XCTAssertEqual(try XCTUnwrap(origin.place?.latitude), 35.6586, accuracy: 0.0001)
        XCTAssertEqual(try XCTUnwrap(origin.place?.longitude), 139.7454, accuracy: 0.0001)
    }

    /// Photos are re-encoded before upload, with or without downscaling, so a
    /// place withheld by a privacy zone is not in the file either.
    func testReencodedPhotosCarryNoPlace() throws {
        for side in [2, 2100] {
            let data = try makeJPEG(side: side)
            XCTAssertNotNil(MediaOrigin(imageData: data, timeZone: boston).place)
            let image = try XCTUnwrap(UIImage(data: data))
            let optimized = try XCTUnwrap(ImageOptimizer.optimizedJPEG(from: image)).data
            let original = try XCTUnwrap(image.jpegData(compressionQuality: 0.95))
            XCTAssertNil(MediaOrigin(imageData: optimized, timeZone: boston).place, "\(side) px")
            XCTAssertNil(MediaOrigin(imageData: original, timeZone: boston).place, "\(side) px, Original")
        }
    }

    /// A photo taken in Tokyo on 2023-09-14.
    private func makeJPEG(side: Int) throws -> Data {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let image = UIGraphicsImageRenderer(size: CGSize(width: side, height: side), format: format).image { _ in }
        let data = NSMutableData()
        let destination = try XCTUnwrap(
            CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(destination, try XCTUnwrap(image.cgImage), properties(
            date: "2023:09:14 10:23:45", offset: "+09:00",
            gps: [kCGImagePropertyGPSLatitude: 35.6586, kCGImagePropertyGPSLatitudeRef: "N",
                  kCGImagePropertyGPSLongitude: 139.7454, kCGImagePropertyGPSLongitudeRef: "E"]) as CFDictionary)
        XCTAssertTrue(CGImageDestinationFinalize(destination))
        return data as Data
    }

    // MARK: Videos

    func testVideoDateKeepsTheOffsetItWasWrittenWith() {
        for raw in ["2023-09-14T10:23:45+0900", "2023-09-14T10:23:45+09:00", "2023-09-14T10:23:45.000+09:00"] {
            let origin = MediaOrigin(videoCreationDate: raw, fallbackDate: nil, location: nil, timeZone: boston)
            XCTAssertEqual(origin.takenAt, date("2023-09-14T01:23:45Z"), raw)
            XCTAssertEqual(origin.tzOffsetMin, 540, raw)
        }
    }

    func testVideoDateInUTCUsesThePhonesZone() {
        let origin = MediaOrigin(videoCreationDate: "2023-07-04T16:00:00Z", fallbackDate: nil,
                                 location: nil, timeZone: boston)
        XCTAssertEqual(origin.takenAt, date("2023-07-04T16:00:00Z"))
        XCTAssertEqual(origin.tzOffsetMin, -240)
    }

    func testVideoFallsBackToTheFileHeaderDate() {
        let header = date("2023-07-04T16:00:00Z")
        XCTAssertEqual(MediaOrigin(videoCreationDate: nil, fallbackDate: header, location: nil,
                                   timeZone: boston).takenAt, header)
        let unset = date("1904-01-01T00:00:00Z")
        XCTAssertNil(MediaOrigin(videoCreationDate: nil, fallbackDate: unset, location: nil,
                                 timeZone: boston).takenAt, "a zeroed header is no date")
    }

    func testVideoLocationStrings() {
        XCTAssertEqual(MediaOrigin.Place(iso6709: "+35.6586+139.7454+040.000/"),
                       .init(latitude: 35.6586, longitude: 139.7454, altitude: 40))
        XCTAssertEqual(MediaOrigin.Place(iso6709: "-33.8568-070.2153/"),
                       .init(latitude: -33.8568, longitude: -70.2153))
        XCTAssertEqual(MediaOrigin.Place(iso6709: "+42.3601-071.0589+010.5CRSWGS_84/"),
                       .init(latitude: 42.3601, longitude: -71.0589, altitude: 10.5))
        for raw in ["", "Boston", "+42.3601/", "+95.0+010.0/"] {
            XCTAssertNil(MediaOrigin.Place(iso6709: raw), raw)
        }
    }

    func testReadsAndStripsARealVideo() async throws {
        let url = try await Self.makeVideo(creationDate: "2023-09-14T10:23:45+0900",
                                           location: "+35.6586+139.7454+040.000/")
        let origin = await MediaOrigin(videoAt: url, timeZone: boston)
        XCTAssertEqual(origin.takenAt, date("2023-09-14T01:23:45Z"))
        XCTAssertEqual(origin.tzOffsetMin, 540)
        XCTAssertEqual(origin.place, .init(latitude: 35.6586, longitude: 139.7454, altitude: 40))

        let stripped = try await VideoMetadata.removingPlace(from: url)
        let left = await MediaOrigin(videoAt: stripped, timeZone: boston)
        XCTAssertNil(left.place)
        let bytes = try Data(contentsOf: stripped)
        XCTAssertNil(bytes.range(of: Data("+35.6586".utf8)), "no trace of the coordinates in the file")
        let tracks = try await AVURLAsset(url: stripped).load(.tracks)
        XCTAssertEqual(tracks.count, 1)
    }

    /// A short movie carrying the metadata an iPhone writes.
    private static func makeVideo(creationDate: String, location: String) async throws -> URL {
        let url = URL.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).mov")
        let writer = try AVAssetWriter(outputURL: url, fileType: .mov)
        writer.metadata = [(AVMetadataIdentifier.quickTimeMetadataCreationDate, creationDate),
                           (.quickTimeMetadataLocationISO6709, location)].map { identifier, value in
            let item = AVMutableMetadataItem()
            item.identifier = identifier
            item.dataType = kCMMetadataBaseDataType_UTF8 as String
            item.value = value as NSString
            return item
        }
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: 64, AVVideoHeightKey: 64,
        ])
        let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: nil)
        writer.add(input)
        XCTAssertTrue(writer.startWriting())
        writer.startSession(atSourceTime: .zero)
        for frame in 0..<5 {
            var buffer: CVPixelBuffer?
            CVPixelBufferCreate(nil, 64, 64, kCVPixelFormatType_32BGRA, nil, &buffer)
            while !input.isReadyForMoreMediaData { try await Task.sleep(for: .milliseconds(5)) }
            adaptor.append(try XCTUnwrap(buffer), withPresentationTime: CMTime(value: Int64(frame), timescale: 10))
        }
        input.markAsFinished()
        await writer.finishWriting()
        return url
    }
}
