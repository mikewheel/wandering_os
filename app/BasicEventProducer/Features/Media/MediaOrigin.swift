import AVFoundation
import Foundation
import ImageIO

/// When and where a photo or video from the library was taken, read from the
/// file's own metadata. The system picker includes that metadata, so this needs
/// no photo-library permission. `UnsentMemos` keeps the same for a voice memo.
struct MediaOrigin: Equatable, Codable, Sendable {
    struct Place: Equatable, Codable, Sendable {
        var latitude: Double
        var longitude: Double
        var altitude: Double?
        var horizontalAccuracy: Double?
    }

    var takenAt: Date?
    /// Minutes east of UTC where it was taken. The phone's current zone stands
    /// in when the file names none. Nil only without a date.
    var tzOffsetMin: Int?
    var place: Place?
}

// MARK: Images

extension MediaOrigin {
    init(imageData: Data, timeZone: TimeZone = .current) {
        guard let source = CGImageSourceCreateWithData(imageData as CFData, nil),
              let properties = CGImageSourceCopyPropertiesAtIndex(
                source, CGImageSourceGetPrimaryImageIndex(source), nil) as? [CFString: Any]
        else { self.init(); return }
        self.init(imageProperties: properties, timeZone: timeZone)
    }

    /// From ImageIO properties: EXIF `DateTimeOriginal` with `OffsetTimeOriginal`, and the GPS block.
    init(imageProperties: [CFString: Any], timeZone: TimeZone) {
        self.init()
        let exif = imageProperties[kCGImagePropertyExifDictionary] as? [CFString: Any] ?? [:]
        if let raw = exif[kCGImagePropertyExifDateTimeOriginal] as? String {
            let offset = (exif[kCGImagePropertyExifOffsetTimeOriginal] as? String).flatMap(Self.offsetMinutes)
            let zone = offset.flatMap { TimeZone(secondsFromGMT: $0 * 60) } ?? timeZone
            if let date = Self.exifDate(raw, in: zone) { setDate(date, offset: offset, timeZone: timeZone) }
        }
        place = (imageProperties[kCGImagePropertyGPSDictionary] as? [CFString: Any]).flatMap(Place.init(gps:))
    }

    /// EXIF writes local time without a zone: "2023:09:14 10:23:45".
    private static func exifDate(_ raw: String, in timeZone: TimeZone) -> Date? {
        guard let match = raw.firstMatch(of: /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/) else { return nil }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        let components = DateComponents(
            calendar: calendar, timeZone: timeZone,
            year: Int(match.1), month: Int(match.2), day: Int(match.3),
            hour: Int(match.4), minute: Int(match.5), second: Int(match.6))
        return components.isValidDate ? components.date : nil
    }
}

extension MediaOrigin.Place {
    fileprivate init?(gps: [CFString: Any]) {
        guard var latitude = gps[kCGImagePropertyGPSLatitude] as? Double,
              var longitude = gps[kCGImagePropertyGPSLongitude] as? Double else { return nil }
        if gps[kCGImagePropertyGPSLatitudeRef] as? String == "S" { latitude = -abs(latitude) }
        if gps[kCGImagePropertyGPSLongitudeRef] as? String == "W" { longitude = -abs(longitude) }
        var altitude = gps[kCGImagePropertyGPSAltitude] as? Double
        if gps[kCGImagePropertyGPSAltitudeRef] as? Int == 1 { altitude = altitude.map { -abs($0) } }
        self.init(checkedLatitude: latitude, longitude: longitude, altitude: altitude,
                  horizontalAccuracy: gps[kCGImagePropertyGPSHPositioningError] as? Double)
    }

    /// Nil for coordinates off the globe, and for 0, 0, which cameras write when they have no fix.
    private init?(checkedLatitude latitude: Double, longitude: Double,
                  altitude: Double?, horizontalAccuracy: Double? = nil) {
        guard abs(latitude) <= 90, abs(longitude) <= 180, latitude != 0 || longitude != 0 else { return nil }
        self.init(latitude: latitude, longitude: longitude, altitude: altitude, horizontalAccuracy: horizontalAccuracy)
    }

    /// The location string in video files, such as "+35.6586+139.7454+040.000/".
    init?(iso6709 raw: String) {
        guard let match = raw.firstMatch(of: /^([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)?/),
              let latitude = Double(match.1), let longitude = Double(match.2) else { return nil }
        self.init(checkedLatitude: latitude, longitude: longitude, altitude: match.3.flatMap { Double($0) })
    }
}

// MARK: Videos

extension MediaOrigin {
    init(videoAt url: URL, timeZone: TimeZone = .current) async {
        let asset = AVURLAsset(url: url)
        let items = (try? await asset.load(.metadata)) ?? []

        func string(_ identifiers: AVMetadataIdentifier...) async -> String? {
            for identifier in identifiers {
                for item in AVMetadataItem.metadataItems(from: items, filteredByIdentifier: identifier) {
                    if let value = try? await item.load(.stringValue) { return value }
                }
            }
            return nil
        }

        let header = try? await asset.load(.creationDate)
        self.init(videoCreationDate: await string(.quickTimeMetadataCreationDate, .commonIdentifierCreationDate),
                  fallbackDate: try? await header?.load(.dateValue),
                  location: await string(.quickTimeMetadataLocationISO6709, .quickTimeUserDataLocationISO6709,
                                         .commonIdentifierLocation),
                  timeZone: timeZone)
    }

    /// `creationDate` is the string an iPhone writes, with the local offset.
    /// `fallbackDate` is the file header's, in UTC.
    init(videoCreationDate: String?, fallbackDate: Date?, location: String?, timeZone: TimeZone) {
        self.init()
        if let raw = videoCreationDate, let date = Self.isoDate(raw) {
            let offset = raw.firstMatch(of: /[+-]\d{2}:?\d{2}$/).flatMap { Self.offsetMinutes(String($0.0)) }
            setDate(date, offset: offset, timeZone: timeZone)
        } else if let fallbackDate, fallbackDate.timeIntervalSince1970 > 0 {
            setDate(fallbackDate, offset: nil, timeZone: timeZone)
        }
        place = location.flatMap(Place.init(iso6709:))
    }

    private static func isoDate(_ raw: String) -> Date? {
        // Foundation wants a colon in the offset; QuickTime omits it.
        let colonized = raw.replacing(/([+-]\d{2})(\d{2})$/) { "\($0.1):\($0.2)" }
        return Formatters.iso8601.date(from: colonized) ?? ISO8601DateFormatter().date(from: colonized)
    }
}

// MARK: Shared

extension MediaOrigin {
    private mutating func setDate(_ date: Date, offset: Int?, timeZone: TimeZone) {
        takenAt = date
        tzOffsetMin = offset ?? EnvelopeBuilder.tzOffsetMinutes(at: date, in: timeZone)
    }

    /// "+09:00" or "+0900" to 540. Nil outside the ±14 h the server accepts.
    private static func offsetMinutes(_ raw: String) -> Int? {
        guard let match = raw.firstMatch(of: /^([+-])(\d{2}):?(\d{2})$/),
              let hours = Int(match.2), let minutes = Int(match.3) else { return nil }
        let total = hours * 60 + minutes
        guard total <= 14 * 60, minutes < 60 else { return nil }
        return match.1 == "-" ? -total : total
    }
}

enum VideoMetadata {
    /// A copy of a video without its location, for an Original video from the
    /// library whose place must not be sent (`LibraryCapturePlan.mustRemovePlaceFromFile`).
    /// The picture and sound are copied as they are, and `.forSharing()` keeps
    /// the make, model, software and creation date. Optimized videos go through
    /// `VideoOptimizer`, which writes none of them.
    static func removingPlace(from url: URL) async throws -> URL {
        let isMPEG4 = ["mp4", "m4v"].contains(url.pathExtension.lowercased())
        guard let export = AVAssetExportSession(asset: AVURLAsset(url: url),
                                                presetName: AVAssetExportPresetPassthrough) else {
            throw CocoaError(.featureUnsupported)
        }
        export.metadataItemFilter = .forSharing()
        let copy = URL.temporaryDirectory.appendingPathComponent(UUID().uuidString + (isMPEG4 ? ".mp4" : ".mov"))
        try await export.export(to: copy, as: isMPEG4 ? .mp4 : .mov)
        return copy
    }
}
