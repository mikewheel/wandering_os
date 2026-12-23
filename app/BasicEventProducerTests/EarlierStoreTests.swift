import SwiftData
import XCTest
@testable import BasicEventProducer

/// A store saved by a build from before events kept what the server has, or
/// that it deleted them, opens with every event as it was.
@MainActor
final class EarlierStoreTests: XCTestCase {
    /// `Event` as those builds stored it. SwiftData names the entity after the
    /// type alone, so both classes read the same table.
    enum Earlier {
        @Model final class Event {
            @Attribute(.unique) var id: UUID
            var createdAt: Date
            var typeRaw: String
            var statusRaw: String
            var text: String?
            var metadataJSON: String?
            var tripId: UUID?
            var streamSessionId: UUID?
            var tzOffsetMin: Int?
            var blobFilename: String?
            var blobMIMEType: String?
            var blobByteCount: Int?
            var attachmentUploadKey: String?
            var lastAttemptAt: Date?
            var lastError: String?
            var remoteID: String?
            var sentAt: Date?
            var attemptCount: Int = 0
            var isRejected: Bool = false
            var revisionSummary: String?
            var savedAfterTripDeletion: Bool = false

            init(id: UUID, createdAt: Date, typeRaw: String, statusRaw: String, text: String?, metadataJSON: String?) {
                self.id = id
                self.createdAt = createdAt
                self.typeRaw = typeRaw
                self.statusRaw = statusRaw
                self.text = text
                self.metadataJSON = metadataJSON
            }
        }
    }

    private var folder: URL!
    private var storeURL: URL { folder.appendingPathComponent("default.store") }
    private let taken = Date(timeIntervalSince1970: 1_782_000_000.123_456)

    override func setUp() async throws {
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("EarlierStore-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }

    override func tearDown() async throws {
        try FileManager.default.removeItem(at: folder)
    }

    func testAStoreFromAnEarlierBuildOpens() throws {
        let note = UUID(), edit = UUID()
        do {
            let container = try ModelContainer(for: Earlier.Event.self, configurations: ModelConfiguration(url: storeURL))
            let sent = Earlier.Event(id: note, createdAt: taken, typeRaw: "note", statusRaw: "sent", text: "Noodles",
                                     metadataJSON: #"{"characterCount":7,"latitude":35.5}"#)
            let waiting = Earlier.Event(id: edit, createdAt: taken + 60, typeRaw: "eventEdit", statusRaw: "failed",
                                        text: "Noodles", metadataJSON: #"{"targetEventId":"\#(note.uuidString.lowercased())"}"#)
            waiting.isRejected = true
            container.mainContext.insert(sent)
            container.mainContext.insert(waiting)
            try container.mainContext.save()
        }

        let container = try ModelContainer(for: Event.self, configurations: ModelConfiguration(url: storeURL))
        let events = try container.mainContext.fetch(FetchDescriptor<Event>(sortBy: [SortDescriptor(\.createdAt)]))

        XCTAssertEqual(events.map(\.id), [note, edit])
        XCTAssertEqual(events[0].text, "Noodles")
        XCTAssertEqual(events[0].createdAt, taken)
        XCTAssertEqual(events[0].metadata, ["characterCount": 7, "latitude": 35.5])
        XCTAssertNil(events[0].serverValues)
        XCTAssertFalse(events[0].deletedOnWebsite)
        XCTAssertTrue(events[1].isRejected)
        XCTAssertEqual(EventEdit(events[1])?.targetID, note)
    }
}
