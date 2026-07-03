import Foundation
import Observation

enum ProducerError: LocalizedError {
    case noEndpoint
    case badResponse

    var errorDescription: String? {
        switch self {
        case .noEndpoint: return "No produce endpoint configured"
        case .badResponse: return "Unexpected server response"
        }
    }
}

/// Delivers events to the configured `produce` endpoint, falling back to the local
/// outbox when there is no endpoint, auto-send is off, or a request fails.
///
/// Wire format (PRD §3.1/§3.2, envelope v1): `multipart/form-data` with a JSON
/// `event` part (canonical envelope, built by `EnvelopeBuilder`) and an optional
/// binary `attachment` part. A 2xx response marks the event `sent`; anything else
/// keeps it in the outbox to retry later.
@MainActor
@Observable
final class EventProducer {
    private let settings: AppSettings
    private let store: EventStore

    var isFlushing = false
    var lastFlushSummary: String?

    init(settings: AppSettings, store: EventStore) {
        self.settings = settings
        self.store = store
    }

    /// Try to deliver a freshly-captured event. Respects the auto-send setting.
    func trySend(_ event: Event) async {
        guard settings.autoSend else { return }        // intentionally left pending
        await deliver(event)
    }

    /// Force a delivery attempt regardless of the auto-send setting (manual "Send").
    func send(_ event: Event) async {
        await deliver(event)
    }

    /// Retry every pending/failed event in the outbox.
    func flushPending() async {
        guard !isFlushing else { return }
        isFlushing = true
        defer { isFlushing = false }

        let pending = store.events(matching: [.pending, .failed])
        guard !pending.isEmpty else { lastFlushSummary = "Nothing to send"; return }

        var sent = 0
        for event in pending where await deliver(event) { sent += 1 }
        let remaining = pending.count - sent
        lastFlushSummary = "Sent \(sent) • \(remaining) still pending"
    }

    @discardableResult
    private func deliver(_ event: Event) async -> Bool {
        guard let endpoint = settings.produceURL else {
            event.status = .pending
            event.lastError = ProducerError.noEndpoint.localizedDescription
            store.save()
            return false
        }

        event.status = .sending
        event.lastAttemptAt = Date()
        store.save()

        do {
            let (request, body) = try makeRequest(for: event, endpoint: endpoint)
            let (data, response) = try await URLSession.shared.upload(for: request, from: body)
            guard let http = response as? HTTPURLResponse else { throw ProducerError.badResponse }

            if (200..<300).contains(http.statusCode) {
                event.status = .sent
                event.sentAt = Date()
                event.lastError = nil
                event.remoteID = Self.parseRemoteID(from: data)
                store.save()
                return true
            } else {
                event.status = .failed
                event.lastError = "HTTP \(http.statusCode)"
                store.save()
                return false
            }
        } catch {
            event.status = .failed
            event.lastError = error.localizedDescription
            store.save()
            return false
        }
    }

    private func makeRequest(for event: Event, endpoint: URL) throws -> (URLRequest, Data) {
        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        let boundary = "Boundary-\(UUID().uuidString)"
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        if !settings.authToken.isEmpty {
            request.setValue("Bearer \(settings.authToken)", forHTTPHeaderField: "Authorization")
        }

        let envelopeData = try EnvelopeBuilder.encode(EnvelopeBuilder.envelope(for: event))

        var body = Data()
        func appendString(_ string: String) { body.append(Data(string.utf8)) }

        appendString("--\(boundary)\r\n")
        appendString("Content-Disposition: form-data; name=\"event\"\r\n")
        appendString("Content-Type: application/json\r\n\r\n")
        body.append(envelopeData)
        appendString("\r\n")

        if let filename = event.blobFilename, let blobData = BlobStore.shared.data(for: filename) {
            appendString("--\(boundary)\r\n")
            appendString("Content-Disposition: form-data; name=\"attachment\"; filename=\"\(filename)\"\r\n")
            appendString("Content-Type: \(event.blobMIMEType ?? "application/octet-stream")\r\n\r\n")
            body.append(blobData)
            appendString("\r\n")
        }

        appendString("--\(boundary)--\r\n")
        return (request, body)
    }

    /// Best-effort extraction of a server-assigned id from a JSON response.
    private static func parseRemoteID(from data: Data) -> String? {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        for key in ["id", "eventId", "event_id", "offset", "messageId"] {
            if let value = object[key] { return String(describing: value) }
        }
        return nil
    }
}
