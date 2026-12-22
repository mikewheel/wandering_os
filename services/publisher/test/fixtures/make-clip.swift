import AVFoundation
import CoreMedia
import CoreVideo
import Foundation

// Writes a short movie that carries the metadata an iPhone writes: creation
// date, ISO 6709 location, make, model and software, plus a timed metadata
// track with one location sample a second. The picture is a moving gradient
// (or noise) and the sound a 440 Hz tone.
// usage: swift make-clip.swift <out.mov> <h264|hevc> <seconds> <width> <height> [fps] [plain|noise] [portrait]

let args = CommandLine.arguments
let outURL = URL(fileURLWithPath: args[1])
let codec: AVVideoCodecType = args[2] == "hevc" ? .hevc : .h264
let seconds = Int(args[3]) ?? 2
let width = Int(args[4]) ?? 320
let height = Int(args[5]) ?? 240
let fps = Int(args.count > 6 ? args[6] : "15") ?? 15
let noisy = args.count > 7 && args[7] == "noise"
var rng: UInt64 = 0x9E3779B97F4A7C15
let deadline = Date().addingTimeInterval(240)

func waitReady(_ input: AVAssetWriterInput, _ what: String) {
    while !input.isReadyForMoreMediaData {
        if Date() > deadline { fatalError("timed out waiting for \(what)") }
        Thread.sleep(forTimeInterval: 0.002)
    }
}

try? FileManager.default.removeItem(at: outURL)
let writer = try AVAssetWriter(outputURL: outURL, fileType: .mov)

func item(_ identifier: AVMetadataIdentifier, _ value: String) -> AVMetadataItem {
    let item = AVMutableMetadataItem()
    item.identifier = identifier
    item.dataType = kCMMetadataBaseDataType_UTF8 as String
    item.value = value as NSString
    return item
}
writer.metadata = [
    item(.quickTimeMetadataCreationDate, "2026-07-08T19:52:13-0400"),
    item(.quickTimeMetadataLocationISO6709, "+42.3601-071.0589+010.500/"),
    item(.quickTimeMetadataMake, "Apple"),
    item(.quickTimeMetadataModel, "iPhone 12 Pro"),
    item(.quickTimeMetadataSoftware, "26.5"),
    item(.quickTimeUserDataLocationISO6709, "+42.3601-071.0589+010.500/"),
]

let videoInput = AVAssetWriterInput(mediaType: .video, outputSettings: [
    AVVideoCodecKey: codec, AVVideoWidthKey: width, AVVideoHeightKey: height,
])
videoInput.expectsMediaDataInRealTime = true
if args.count > 8 && args[8] == "portrait" { videoInput.transform = CGAffineTransform(rotationAngle: .pi / 2) }
let adaptor = AVAssetWriterInputPixelBufferAdaptor(
    assetWriterInput: videoInput,
    sourcePixelBufferAttributes: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        kCVPixelBufferWidthKey as String: width,
        kCVPixelBufferHeightKey as String: height,
    ])
writer.add(videoInput)

let sampleRate = 44_100.0
let audioInput = AVAssetWriterInput(mediaType: .audio, outputSettings: [
    AVFormatIDKey: kAudioFormatMPEG4AAC,
    AVSampleRateKey: sampleRate,
    AVNumberOfChannelsKey: 1,
    AVEncoderBitRateKey: 64_000,
])
audioInput.expectsMediaDataInRealTime = true
writer.add(audioInput)

// A timed metadata track with one location sample per second, as iPhone cameras write.
let locSpec: [String: Any] = [
    kCMMetadataFormatDescriptionMetadataSpecificationKey_Identifier as String:
        AVMetadataIdentifier.quickTimeMetadataLocationISO6709.rawValue,
    kCMMetadataFormatDescriptionMetadataSpecificationKey_DataType as String:
        kCMMetadataDataType_QuickTimeMetadataLocation_ISO6709 as String,
]
var metaDesc: CMFormatDescription?
CMMetadataFormatDescriptionCreateWithMetadataSpecifications(
    allocator: nil, metadataType: kCMMetadataFormatType_Boxed,
    metadataSpecifications: [locSpec] as CFArray, formatDescriptionOut: &metaDesc)
let metaInput = AVAssetWriterInput(mediaType: .metadata, outputSettings: nil, sourceFormatHint: metaDesc)
metaInput.expectsMediaDataInRealTime = true
let metaAdaptor = AVAssetWriterInputMetadataAdaptor(assetWriterInput: metaInput)
writer.add(metaInput)

guard writer.startWriting() else { fatalError("startWriting: \(String(describing: writer.error))") }
writer.startSession(atSourceTime: .zero)

var asbd = AudioStreamBasicDescription(
    mSampleRate: sampleRate, mFormatID: kAudioFormatLinearPCM,
    mFormatFlags: kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked,
    mBytesPerPacket: 2, mFramesPerPacket: 1, mBytesPerFrame: 2, mChannelsPerFrame: 1,
    mBitsPerChannel: 16, mReserved: 0)
var format: CMAudioFormatDescription?
CMAudioFormatDescriptionCreate(allocator: nil, asbd: &asbd, layoutSize: 0, layout: nil,
                               magicCookieSize: 0, magicCookie: nil, extensions: nil,
                               formatDescriptionOut: &format)

func appendVideo(frame: Int) {
    var buffer: CVPixelBuffer?
    CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_32BGRA, nil, &buffer)
    guard let buffer else { fatalError("no pixel buffer") }
    CVPixelBufferLockBaseAddress(buffer, [])
    let base = CVPixelBufferGetBaseAddress(buffer)!.assumingMemoryBound(to: UInt8.self)
    let stride = CVPixelBufferGetBytesPerRow(buffer)
    for y in 0..<height {
        for x in 0..<width {
            let p = y * stride + x * 4
            if noisy {
                rng ^= rng << 13; rng ^= rng >> 7; rng ^= rng << 17
                base[p] = UInt8(truncatingIfNeeded: rng)
                base[p + 1] = UInt8(truncatingIfNeeded: rng >> 8)
                base[p + 2] = UInt8(truncatingIfNeeded: rng >> 16)
            } else {
                base[p] = UInt8((x + frame * 4) % 256)
                base[p + 1] = UInt8((y + frame * 2) % 256)
                base[p + 2] = UInt8((x + y) % 256)
            }
            base[p + 3] = 255
        }
    }
    CVPixelBufferUnlockBaseAddress(buffer, [])
    waitReady(videoInput, "video")
    adaptor.append(buffer, withPresentationTime: CMTime(value: CMTimeValue(frame), timescale: CMTimeScale(fps)))
}

func appendAudio(from start: Int, count: Int) {
    var samples = [Int16](repeating: 0, count: count)
    for i in 0..<count {
        samples[i] = Int16(8_000 * sin(2 * Double.pi * 440 * Double(start + i) / sampleRate))
    }
    var block: CMBlockBuffer?
    let bytes = count * 2
    CMBlockBufferCreateWithMemoryBlock(allocator: nil, memoryBlock: nil, blockLength: bytes,
                                       blockAllocator: nil, customBlockSource: nil, offsetToData: 0,
                                       dataLength: bytes, flags: 0, blockBufferOut: &block)
    samples.withUnsafeBytes { raw in
        _ = CMBlockBufferReplaceDataBytes(with: raw.baseAddress!, blockBuffer: block!,
                                          offsetIntoDestination: 0, dataLength: bytes)
    }
    var sample: CMSampleBuffer?
    CMAudioSampleBufferCreateReadyWithPacketDescriptions(
        allocator: nil, dataBuffer: block!, formatDescription: format!,
        sampleCount: count,
        presentationTimeStamp: CMTime(value: CMTimeValue(start), timescale: CMTimeScale(sampleRate)),
        packetDescriptions: nil, sampleBufferOut: &sample)
    waitReady(audioInput, "audio")
    audioInput.append(sample!)
}

// Interleave: one video frame, then the audio that belongs to it.
let framesPerVideoFrame = Int(sampleRate) / fps
var written = 0
for frame in 0..<(seconds * fps) {
    appendVideo(frame: frame)
    if frame % fps == 0 {
        let loc = AVMutableMetadataItem()
        loc.identifier = .quickTimeMetadataLocationISO6709
        loc.dataType = kCMMetadataDataType_QuickTimeMetadataLocation_ISO6709 as String
        loc.value = "+42.3601-071.0589+010.500/" as NSString
        let start = CMTime(value: CMTimeValue(frame), timescale: CMTimeScale(fps))
        let group = AVTimedMetadataGroup(
            items: [loc],
            timeRange: CMTimeRange(start: start, duration: CMTime(value: CMTimeValue(fps), timescale: CMTimeScale(fps))))
        waitReady(metaInput, "metadata")
        metaAdaptor.append(group)
    }
    appendAudio(from: written, count: framesPerVideoFrame)
    written += framesPerVideoFrame
}
videoInput.markAsFinished()
audioInput.markAsFinished()
metaInput.markAsFinished()

let done = DispatchSemaphore(value: 0)
writer.finishWriting { done.signal() }
done.wait()
if writer.status != .completed { fatalError("finish: \(String(describing: writer.error))") }
print("wrote \(outURL.path)")
