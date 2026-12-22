import AVFoundation
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

// Re-encodes a clip with AVAssetExportSession, optionally keeping only the
// metadata `.forSharing()` allows and embedding the frame at 0.5 s as cover
// art (`itunes` writes it as iTunes cover art, otherwise as common artwork).
// usage: swift export-clip.swift <in> <out.mp4|out.mov> <passthrough|medium|540|720|1080|hevc1080> <sharing|none> [artwork|noart] [itunes]

let args = CommandLine.arguments
let inURL = URL(fileURLWithPath: args[1])
let outURL = URL(fileURLWithPath: args[2])
let presetName = args[3]
let filter = args[4] == "sharing"
let withArtwork = args.count > 5 && args[5] == "artwork"

let presets: [String: String] = [
    "passthrough": AVAssetExportPresetPassthrough,
    "medium": AVAssetExportPresetMediumQuality,
    "540": AVAssetExportPreset960x540,
    "720": AVAssetExportPreset1280x720,
    "1080": AVAssetExportPreset1920x1080,
    "hevc1080": AVAssetExportPresetHEVC1920x1080,
]

func jpeg(from image: CGImage) -> Data {
    let data = NSMutableData()
    let dest = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(dest, image, [kCGImageDestinationLossyCompressionQuality: 0.8] as CFDictionary)
    CGImageDestinationFinalize(dest)
    return data as Data
}

let asset = AVURLAsset(url: inURL)
try? FileManager.default.removeItem(at: outURL)
guard let export = AVAssetExportSession(asset: asset, presetName: presets[presetName]!) else {
    fatalError("no export session for \(presetName)")
}
export.shouldOptimizeForNetworkUse = true
if filter { export.metadataItemFilter = .forSharing() }

let started = Date()
if withArtwork {
    let generator = AVAssetImageGenerator(asset: asset)
    generator.appliesPreferredTrackTransform = true
    generator.maximumSize = CGSize(width: 1280, height: 1280)
    let frame = try await generator.image(at: CMTime(seconds: 0.5, preferredTimescale: 600)).image
    let poster = jpeg(from: frame)
    let item = AVMutableMetadataItem()
    if args.count > 6 && args[6] == "itunes" {
        item.identifier = .iTunesMetadataCoverArt
    } else {
        item.identifier = .commonIdentifierArtwork
    }
    item.dataType = kCMMetadataBaseDataType_JPEG as String
    item.value = poster as NSData
    export.metadata = [item]
    print("poster bytes \(poster.count), \(frame.width)x\(frame.height)")
}
let fileType: AVFileType = outURL.pathExtension == "mov" ? .mov : .mp4
try await export.export(to: outURL, as: fileType)
let size = (try FileManager.default.attributesOfItem(atPath: outURL.path)[.size] as? Int) ?? 0
let seconds = try await asset.load(.duration).seconds
print(String(format: "%@ %@ -> %d bytes, %.2f Mbit/s, export %.2fs",
             presetName, outURL.lastPathComponent, size,
             Double(size) * 8 / seconds / 1_000_000, Date().timeIntervalSince(started)))
