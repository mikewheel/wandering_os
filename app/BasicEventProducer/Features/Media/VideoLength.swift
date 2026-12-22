import Foundation

/// The longest clip the app sends. A minute of 720p is at most about 56 MB,
/// which keeps every clip playable on the pages and an upload over cellular
/// to a few minutes. The camera stops recording there; a longer clip from
/// the library is refused when it is picked.
enum VideoLength {
    static let maximum: TimeInterval = 60

    /// Why a clip of this length can't be sent, or nil when it can. Lengths
    /// round to the second, so a "1:00" clip of 60.4 s is taken.
    static func refusal(forDuration seconds: TimeInterval) -> String? {
        guard seconds.isFinite, seconds.rounded() > maximum else { return nil }
        let whole = Int(seconds.rounded())
        let length = String(format: "%d:%02d", whole / 60, whole % 60)
        return "This video runs \(length). Videos can be up to a minute long; trim it in Photos and pick it again."
    }
}
