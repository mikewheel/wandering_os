import Foundation

/// The phone could not store the file of an event, as when it is full.
struct FileNotStored: LocalizedError {
    var errorDescription: String? { "Not sent: the phone could not store the file. Free some space, then send again." }
}

/// On-disk storage for event binary payloads (images, video, audio, BLE dumps).
///
/// Files live under Application Support/Blobs and are referenced from `Event` by
/// filename only, so the SwiftData store stays small.
struct BlobStore {
    static let shared = BlobStore()

    let directory: URL

    init() {
        let base = (try? FileManager.default.url(for: .applicationSupportDirectory,
                                                 in: .userDomainMask,
                                                 appropriateFor: nil,
                                                 create: true)) ?? URL.temporaryDirectory
        let dir = base.appendingPathComponent("Blobs", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        self.directory = dir
    }

    /// Write raw bytes and return the generated filename + size.
    @discardableResult
    func write(_ data: Data, fileExtension: String) throws -> (filename: String, byteCount: Int) {
        let filename = UUID().uuidString + (fileExtension.isEmpty ? "" : ".\(fileExtension)")
        do {
            try data.write(to: url(for: filename), options: .atomic)
        } catch {
            throw FileNotStored()
        }
        return (filename, data.count)
    }

    /// Copy an already-recorded file (audio/video) into the blob store.
    @discardableResult
    func adopt(fileAt source: URL) throws -> (filename: String, byteCount: Int) {
        let ext = source.pathExtension
        let filename = UUID().uuidString + (ext.isEmpty ? "" : ".\(ext)")
        let dest = url(for: filename)
        do {
            try FileManager.default.copyItem(at: source, to: dest)
        } catch {
            try? FileManager.default.removeItem(at: dest)   // what a full phone took of it
            throw FileNotStored()
        }
        return (filename, fileSize(of: filename) ?? 0)
    }

    func url(for filename: String) -> URL { directory.appendingPathComponent(filename) }
    /// Bytes in the file now; nil when it is missing.
    func fileSize(of filename: String) -> Int? {
        (try? FileManager.default.attributesOfItem(atPath: url(for: filename).path))?[.size] as? Int
    }
    func data(for filename: String) -> Data? { try? Data(contentsOf: url(for: filename)) }
    func delete(_ filename: String) { try? FileManager.default.removeItem(at: url(for: filename)) }
}
