import AVFoundation
import Foundation

/// The voice memo that has not been sent yet, in a folder of its own. It
/// outlives the Audio screen and the app. Beside the recording lies a note of
/// when and where it was made.
struct UnsentMemos: Sendable {
    struct Memo: Equatable {
        let url: URL
        let origin: MediaOrigin
        /// Nil when the file cannot be played: the app ended during the
        /// recording, and nothing closed the file.
        let duration: TimeInterval?
    }

    static let shared = UnsentMemos(directory: .applicationSupportDirectory.appending(path: "UnsentMemos"))

    let directory: URL

    /// Where to record the next memo.
    func newFile() -> URL { directory.appending(path: UUID().uuidString + ".m4a") }

    /// Notes when and where the memo in `url` is made. Called before the
    /// recording starts, because it also makes the folder.
    func note(_ origin: MediaOrigin, for url: URL) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try JSONEncoder().encode(origin).write(to: noteFile(of: url), options: .atomic)
    }

    /// The newest memo.
    var last: Memo? {
        recordings
            .map { Memo(url: $0, origin: origin(of: $0), duration: Self.duration(of: $0)) }
            .max { ($0.origin.takenAt ?? .distantPast) < ($1.origin.takenAt ?? .distantPast) }
    }

    func remove(_ url: URL) {
        try? FileManager.default.removeItem(at: url)
        try? FileManager.default.removeItem(at: noteFile(of: url))
    }

    /// Removes every memo but this one.
    func keepOnly(_ url: URL) {
        for other in recordings where other != url { remove(other) }
    }

    private var recordings: [URL] {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? []
        return names.filter { $0.hasSuffix(".m4a") }.map { directory.appending(path: $0) }
    }

    /// Empty without a readable note. The memo then counts as recorded now.
    private func origin(of url: URL) -> MediaOrigin {
        guard let note = try? Data(contentsOf: noteFile(of: url)) else { return MediaOrigin() }
        return (try? JSONDecoder().decode(MediaOrigin.self, from: note)) ?? MediaOrigin()
    }

    private func noteFile(of url: URL) -> URL { url.deletingPathExtension().appendingPathExtension("json") }

    private static func duration(of url: URL) -> TimeInterval? {
        guard let file = try? AVAudioFile(forReading: url), file.length > 0 else { return nil }
        return Double(file.length) / file.processingFormat.sampleRate
    }
}
