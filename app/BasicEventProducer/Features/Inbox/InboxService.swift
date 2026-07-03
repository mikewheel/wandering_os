import Foundation
import Observation

struct InboxMessage: Identifiable {
    let id: String
    let preview: String
    let pretty: String
}

/// The "consume / pull" side — a stub that fetches incoming events from the
/// configured consume endpoint. Deliberately schema-flexible so it can sit in
/// front of a Kafka topic, a queue, or a plain JSON array later.
@MainActor
@Observable
final class InboxService {
    @ObservationIgnored private let settings: AppSettings

    var messages: [InboxMessage] = []
    var isFetching = false
    var lastError: String?
    var lastFetched: Date?

    init(settings: AppSettings) {
        self.settings = settings
    }

    var hasEndpoint: Bool { settings.consumeURL != nil }

    func fetch() async {
        guard let url = settings.consumeURL else {
            lastError = "No consume endpoint configured."
            return
        }
        isFetching = true
        lastError = nil
        defer { isFetching = false }

        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if !settings.authToken.isEmpty {
            request.setValue("Bearer \(settings.authToken)", forHTTPHeaderField: "Authorization")
        }

        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            guard let http = response as? HTTPURLResponse else { lastError = "Unexpected response"; return }
            guard (200..<300).contains(http.statusCode) else { lastError = "HTTP \(http.statusCode)"; return }
            messages = Self.parse(data)
            lastFetched = Date()
        } catch {
            lastError = error.localizedDescription
        }
    }

    static func parse(_ data: Data) -> [InboxMessage] {
        guard let root = try? JSONDecoder().decode(JSONValue.self, from: data) else { return [] }
        let items: [JSONValue]
        switch root {
        case .array(let array):
            items = array
        case .object(let object):
            if case .array(let array)? = object["events"] { items = array }
            else if case .array(let array)? = object["messages"] { items = array }
            else { items = [root] }
        default:
            items = [root]
        }
        return items.enumerated().map { index, value in
            var fields: [String: JSONValue] = [:]
            if case .object(let object) = value { fields = object }
            let id = fields["id"]?.displayString ?? "#\(index + 1)"
            let preview = fields["text"]?.displayString
                ?? fields["type"]?.displayString
                ?? value.displayString
            return InboxMessage(id: id, preview: preview, pretty: JSONValue.prettyValue(value))
        }
    }
}
