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

    /// Set by the app so buffered stream fixes flush as a batch before any other
    /// event goes out (PRD §4.3 — piggyback on the same radio wake).
    @ObservationIgnored var flushBufferedFixes: (() async -> Void)?

    /// Fired after each successful delivery — the Inbox polls soon after
    /// (PRD §4.5), catching bot replies without waiting for the timer.
    @ObservationIgnored var onDelivered: (() -> Void)?

    /// Attachments above this ride Wi-Fi only when the setting is on (§4.4).
    static let wifiOnlyThresholdBytes = 2 * 1024 * 1024

    /// Earliest next automatic retry per event (exponential backoff + jitter).
    /// In-memory on purpose: a relaunch retries immediately, which is fine.
    @ObservationIgnored private var nextAttemptAt: [UUID: Date] = [:]
    @ObservationIgnored private let connectivity = ConnectivityMonitor()

    init(settings: AppSettings, store: EventStore) {
        self.settings = settings
        self.store = store
    }

    /// Try to deliver a freshly-captured event. Respects the auto-send setting.
    func trySend(_ event: Event) async {
        if event.type != .locationStream { await flushBufferedFixes?() }
        guard settings.autoSend else { return }        // intentionally left pending
        await deliver(event)
    }

    /// Force a delivery attempt regardless of the auto-send setting (manual "Send").
    func send(_ event: Event) async {
        if event.type != .locationStream { await flushBufferedFixes?() }
        await deliver(event)
    }

    /// Deliver stream fixes as one `events` batch. Respects the auto-send setting
    /// (off / no endpoint leaves them pending in the Outbox, as with singles).
    func trySendBatch(_ events: [Event]) async {
        guard settings.autoSend else { return }
        await deliverBatch(events)
    }

    /// Retry every pending/failed event in the outbox — attachment-less stream
    /// fixes drain as `events` batches, everything else one at a time.
    func flushPending() async {
        guard !isFlushing else { return }
        isFlushing = true
        defer { isFlushing = false }

        let now = Date()
        let pending = store.events(matching: [.pending, .failed])
            .filter { (nextAttemptAt[$0.id] ?? .distantPast) <= now }   // backoff gate
        guard !pending.isEmpty else { lastFlushSummary = "Nothing to send"; return }

        var streams: [Event] = []
        var singles: [Event] = []
        for event in pending {
            if event.type == .locationStream, !event.hasBlob { streams.append(event) }
            else { singles.append(event) }
        }

        var sent = 0
        var index = 0
        while index < streams.count {
            let chunk = Array(streams[index..<min(index + 20, streams.count)])
            if await deliverBatch(chunk) { sent += chunk.count }
            index += 20
        }
        for event in singles where await deliver(event) { sent += 1 }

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

        // Wi-Fi-only gate for large attachments (§4.4) — no backoff, just wait.
        if settings.wifiOnlyLargeAttachments, connectivity.isExpensive,
           let bytes = event.blobByteCount, bytes > Self.wifiOnlyThresholdBytes {
            event.status = .pending
            event.lastError = "Waiting for Wi-Fi (attachment over 2 MB)"
            store.save()
            return false
        }

        event.status = .sending
        event.lastAttemptAt = Date()
        store.save()

        do {
            let (request, body) = try makeRequest(for: event, endpoint: endpoint)
            let (data, response): (Data, URLResponse)
            if event.hasBlob {
                // Background session: an in-flight attachment survives suspension.
                (data, response) = try await BackgroundUploader.shared.upload(request, body: body)
            } else {
                (data, response) = try await URLSession.shared.upload(for: request, from: body)
            }
            guard let http = response as? HTTPURLResponse else { throw ProducerError.badResponse }

            if (200..<300).contains(http.statusCode) {
                markSent(event, remoteID: Self.parseRemoteID(from: data))
                return true
            } else {
                registerFailure(event, message: Self.errorMessage(from: data, statusCode: http.statusCode))
                return false
            }
        } catch {
            registerFailure(event, message: error.localizedDescription)
            return false
        }
    }

    private func markSent(_ event: Event, remoteID: String?) {
        event.status = .sent
        event.sentAt = Date()
        event.lastError = nil
        event.attemptCount = 0
        if let remoteID { event.remoteID = remoteID }
        nextAttemptAt.removeValue(forKey: event.id)
        store.save()
        onDelivered?()
    }

    /// Failure bookkeeping: exponential backoff + jitter per event (§4.4).
    private func registerFailure(_ event: Event, message: String) {
        event.status = .failed
        event.lastError = message
        event.attemptCount += 1
        nextAttemptAt[event.id] = Date().addingTimeInterval(
            RetryPolicy.delay(forAttempt: event.attemptCount))
        store.save()
    }

    /// Prefer the server's actionable `{"error": "…"}` message over a bare code.
    private static func errorMessage(from data: Data, statusCode: Int) -> String {
        if let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let error = object["error"] as? String, !error.isEmpty {
            return error
        }
        return "HTTP \(statusCode)"
    }

    /// Deliver a batch of attachment-less events as one `events` multipart part
    /// (PRD §3.1). All-or-nothing status bookkeeping.
    @discardableResult
    private func deliverBatch(_ events: [Event]) async -> Bool {
        guard !events.isEmpty else { return true }
        guard let endpoint = settings.produceURL else {
            for event in events {
                event.status = .pending
                event.lastError = ProducerError.noEndpoint.localizedDescription
            }
            store.save()
            return false
        }

        for event in events {
            event.status = .sending
            event.lastAttemptAt = Date()
        }
        store.save()

        do {
            let (request, body) = try makeBatchRequest(for: events, endpoint: endpoint)
            let (data, response) = try await URLSession.shared.upload(for: request, from: body)
            guard let http = response as? HTTPURLResponse else { throw ProducerError.badResponse }

            if (200..<300).contains(http.statusCode) {
                for event in events { markSent(event, remoteID: nil) }
                return true
            } else {
                let message = Self.errorMessage(from: data, statusCode: http.statusCode)
                for event in events { registerFailure(event, message: message) }
                return false
            }
        } catch {
            for event in events { registerFailure(event, message: error.localizedDescription) }
            return false
        }
    }

    private func makeBatchRequest(for events: [Event], endpoint: URL) throws -> (URLRequest, Data) {
        let (request, boundary) = baseRequest(endpoint: endpoint)
        let envelopesData = try EnvelopeBuilder.encodeBatch(events.map(EnvelopeBuilder.envelope(for:)))

        var body = Data()
        func appendString(_ string: String) { body.append(Data(string.utf8)) }

        appendString("--\(boundary)\r\n")
        appendString("Content-Disposition: form-data; name=\"events\"\r\n")
        appendString("Content-Type: application/json\r\n\r\n")
        body.append(envelopesData)
        appendString("\r\n")
        appendString("--\(boundary)--\r\n")
        return (request, body)
    }

    private func baseRequest(endpoint: URL) -> (URLRequest, String) {
        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        let boundary = "Boundary-\(UUID().uuidString)"
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        if !settings.authToken.isEmpty {
            request.setValue("Bearer \(settings.authToken)", forHTTPHeaderField: "Authorization")
        }
        return (request, boundary)
    }

    private func makeRequest(for event: Event, endpoint: URL) throws -> (URLRequest, Data) {
        let (request, boundary) = baseRequest(endpoint: endpoint)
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
