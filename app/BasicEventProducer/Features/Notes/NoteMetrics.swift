import Foundation

/// The length figures stored with a note.
enum NoteMetrics {
    static func metadata(for text: String) -> [String: JSONValue] {
        ["characterCount": .int(text.count),
         "paragraphCount": .int(paragraphCount(of: text))]
    }

    static func paragraphCount(of text: String) -> Int {
        text.components(separatedBy: .newlines)
            .filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
            .count
    }
}
