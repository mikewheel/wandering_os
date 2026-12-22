import AVFoundation
import UIKit

/// Video upload compression, the video side of the "Optimized" media quality
/// (PRD §4.4): a 1280×720 H.264 and AAC MP4, which every browser plays, at up
/// to about 56 MB a minute. The file holds the picture, the sound and one frame
/// as cover art, the form the publisher's media cleaner turns into a poster.
/// The place, the device details and the capture date are left out.
enum VideoOptimizer {
    /// Where the cover art comes from: half a second in, or the middle of a shorter clip.
    static let coverTime: TimeInterval = 0.5

    /// A new `.mp4` in the temporary folder. The caller deletes it once it is stored.
    ///
    /// The file is written by the M4V writer, an MP4 marked `M4V ` and compatible
    /// with `isom` and `mp42`. On iOS only that writer stores cover art as an
    /// iTunes `covr` item, the form the publisher's media cleaner reads; the
    /// plain MP4 writer stores it as a `udta/thmb` box instead. `cover` makes
    /// the cover art.
    static func optimized(from source: URL,
                          cover: (AVAsset) async throws -> AVMetadataItem? = coverArt(for:)) async throws -> URL {
        let asset = AVURLAsset(url: source)
        guard let export = AVAssetExportSession(asset: asset, presetName: AVAssetExportPreset1280x720) else {
            throw CocoaError(.featureUnsupported)
        }
        export.shouldOptimizeForNetworkUse = true
        export.metadataItemFilter = .forSharing()
        // Items set here replace everything the source carried. An empty list does not: the
        // export then writes the source's creation date. So a clip with no frame to show
        // gets a tag naming the app in place of the cover.
        export.metadata = [(try? await cover(asset)) ?? appTag]
        let output = URL.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".mp4")
        try await export.export(to: output, as: .m4v)
        return output
    }

    /// An iTunes encoding-tool item that names the app and nothing else.
    private static var appTag: AVMetadataItem {
        let item = AVMutableMetadataItem()
        item.identifier = .iTunesMetadataEncodingTool
        item.dataType = kCMMetadataBaseDataType_UTF8 as String
        item.value = "Wandering OS" as NSString
        return item
    }

    /// What the capture screen says when `optimized(from:)` fails. Sending the
    /// clip as recorded helps only when the converter cannot read or encode it;
    /// a full disk or an interrupted export calls for another try.
    static func failureMessage(for error: Error) -> String {
        guard isFormatProblem(error) else {
            return "Not sent: the video couldn't be prepared. \(error.localizedDescription)"
        }
        return "Not sent: this video couldn't be converted to MP4. "
            + "Set Media quality to Original in Settings to send it as recorded."
    }

    private static func isFormatProblem(_ error: Error) -> Bool {
        if let error = error as? AVError {
            let unreadable: [AVError.Code] = [.decodeFailed, .decoderNotFound, .encoderNotFound,
                                              .fileFormatNotRecognized, .formatUnsupported, .failedToParse,
                                              .invalidSourceMedia, .operationNotSupportedForAsset]
            return unreadable.contains(error.code)
        }
        // No export session takes the clip with the 720p preset.
        return (error as? CocoaError)?.code == .featureUnsupported
    }

    /// One frame as a JPEG `covr` item, upright and at most 1600 px on its long edge.
    static func coverArt(for asset: AVAsset) async throws -> AVMetadataItem? {
        let duration = try await asset.load(.duration).seconds
        guard duration.isFinite, duration > 0 else { return nil }
        let generator = AVAssetImageGenerator(asset: asset)
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: 1600, height: 1600)
        let time = CMTime(seconds: min(coverTime, duration / 2), preferredTimescale: 600)
        let frame = try await generator.image(at: time).image
        guard let jpeg = UIImage(cgImage: frame).jpegData(compressionQuality: 0.8) else { return nil }
        let item = AVMutableMetadataItem()
        item.identifier = .iTunesMetadataCoverArt
        item.dataType = kCMMetadataBaseDataType_JPEG as String
        item.value = jpeg as NSData
        return item
    }
}
