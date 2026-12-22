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
/// keeps it in the outbox. `ResendPolicy` decides what is sent again and when.
@MainActor
@Observable
final class EventProducer {
    /// Carries one request. `hasAttachment` selects the background session.
    typealias Transport = (_ request: URLRequest, _ body: Data, _ hasAttachment: Bool) async throws
        -> (Data, URLResponse)

    private let settings: AppSettings
    private let store: EventStore

    private(set) var isFlushing = false
    var lastFlushSummary: String?

    /// Set by the app so buffered stream fixes flush as a batch before any other
    /// event goes out (PRD §4.3 — piggyback on the same radio wake).
    @ObservationIgnored var flushBufferedFixes: (() async -> Void)?

    /// Fixes the tracking engine is holding for its next batch. Automatic passes
    /// leave them alone.
    @ObservationIgnored var bufferedFixIDs: (() -> Set<UUID>)?

    /// Fired after each successful delivery — the Inbox polls soon after
    /// (PRD §4.5), catching bot replies without waiting for the timer.
    @ObservationIgnored var onDelivered: (() -> Void)?

    /// Set by the app: asks iOS for time to finish a send that no screen waits
    /// for, in case the user leaves the app first.
    @ObservationIgnored var keepAwake: ((_ name: String, _ work: Task<Void, Never>) -> Void)?

    /// Most events the app puts in one `events` request.
    static let batchSize = 20

    /// Earliest next automatic retry per event (exponential backoff + jitter).
    /// In-memory on purpose: a relaunch retries immediately, which is fine.
    @ObservationIgnored private var nextAttemptAt: [UUID: Date] = [:]
    /// Automatic passes stopped in a row by the network or the server.
    @ObservationIgnored private var stoppedPasses = 0
    @ObservationIgnored private var pausedUntil: Date?
    @ObservationIgnored private var nextPass: Task<Void, Never>?
    /// Events that automatic passes leave alone until they are released.
    @ObservationIgnored private var heldIDs: Set<UUID> = []
    /// Requests carrying fixes that have no answer yet, and the callers of
    /// `fixesAnswered` waiting for them.
    @ObservationIgnored private var fixRequestsInFlight = 0
    @ObservationIgnored private var waitingForFixes: [CheckedContinuation<Void, Never>] = []
    @ObservationIgnored private let network: () -> NetworkStatus
    @ObservationIgnored private let transport: Transport
    @ObservationIgnored private let now: () -> Date

    init(settings: AppSettings,
         store: EventStore,
         network: @escaping () -> NetworkStatus,
         transport: @escaping Transport = EventProducer.urlSessionTransport,
         now: @escaping () -> Date = { Date() }) {
        self.settings = settings
        self.store = store
        self.network = network
        self.transport = transport
        self.now = now
    }

    /// Background session for attachments: an in-flight upload survives suspension.
    nonisolated static func urlSessionTransport(_ request: URLRequest, body: Data,
                                                hasAttachment: Bool) async throws -> (Data, URLResponse) {
        hasAttachment
            ? try await BackgroundUploader.shared.upload(request, body: body)
            : try await URLSession.shared.upload(for: request, from: body)
    }

    // MARK: Sending one capture

    /// Try to deliver a freshly-captured event. Respects the auto-send setting.
    func trySend(_ event: Event) async {
        if event.type != .locationStream { await flushBufferedFixes?() }
        guard settings.autoSend else { return }        // intentionally left pending
        await deliver(event)
        scheduleNextPass()
    }

    /// Start delivering a freshly captured event and return at once. The event
    /// is already saved, so the screen that made it can close while the upload
    /// runs or waits for the network. Respects the auto-send setting.
    @discardableResult
    func submit(_ event: Event) -> Task<Void, Never> {
        startSend("Send event") { await self.trySend(event) }
    }

    /// Start a send that no screen waits for. `name` labels the background
    /// time iOS is asked for.
    @discardableResult
    func startSend(_ name: String, _ work: @escaping @MainActor () async -> Void) -> Task<Void, Never> {
        let task = Task { await work() }
        keepAwake?(name, task)
        return task
    }

    /// Keeps automatic passes away from an event until `release`, while its
    /// maker still has work to do before it goes out. "Send all" and the Send
    /// button still send it. Held in memory, so a relaunch lets it go.
    func hold(_ id: UUID) { heldIDs.insert(id) }

    func release(_ id: UUID) { heldIDs.remove(id) }

    /// Force a delivery attempt regardless of the auto-send setting (manual "Send").
    func send(_ event: Event) async {
        if event.type != .locationStream { await flushBufferedFixes?() }
        await deliver(event)
        scheduleNextPass()
    }

    /// Deliver stream fixes as one `events` batch. Respects the auto-send setting
    /// (off / no endpoint leaves them pending in the Outbox, as with singles).
    func trySendBatch(_ events: [Event]) async {
        guard settings.autoSend else { return }
        // Delivered in this call, so the fixes are marked as sending before
        // an automatic pass can pick them up.
        await deliverBatch(events)
        scheduleNextPass()
    }

    /// Returns once no request carrying fixes is waiting for an answer,
    /// whether a batch, an automatic pass or a tap sent it, so that an event
    /// sent next reaches the server after those fixes.
    func fixesAnswered() async {
        while fixRequestsInFlight > 0 {
            await withCheckedContinuation { waitingForFixes.append($0) }
        }
    }

    // MARK: Sending what is waiting

    /// "Send all": every unsent event, whatever the auto-send setting, its
    /// backoff or an earlier refusal. Only the Wi-Fi rule still applies.
    func flushPending() async {
        await runPass(automatic: false)
    }

    /// Send the events that are due. Runs when the app becomes active, when the
    /// network returns, when a backoff ends and when an edit is queued.
    func resendDue() async {
        await runPass(automatic: true)
    }

    private func runPass(automatic: Bool) async {
        guard !isFlushing else { return }
        guard !waitingIDs(automatic: automatic).isEmpty else {
            if !automatic { lastFlushSummary = "Nothing to send" }
            scheduleNextPass()
            return
        }
        isFlushing = true
        defer {
            isFlushing = false
            scheduleNextPass()
        }

        await flushBufferedFixes?()
        let waiting = waitingIDs(automatic: automatic)
        for ids in requests(for: waiting) {
            // Looked up again each time: an event can be deleted while the pass runs.
            let events = ids.compactMap(store.event(withId:))
            let outcome = events.count > 1 ? await deliverBatch(events) : await deliverFirst(of: events)
            if automatic, outcome == .failed {
                // The cause is most likely the network or the server, so the rest would fail too.
                stoppedPasses += 1
                pausedUntil = now().addingTimeInterval(RetryPolicy.delay(forAttempt: stoppedPasses))
                break
            }
        }
        let sent = waiting.filter { store.event(withId: $0)?.status == .sent }.count
        lastFlushSummary = "Sent \(sent) • \(waiting.count - sent) still pending"
    }

    private func deliverFirst(of events: [Event]) async -> Outcome {
        guard let event = events.first else { return .held }
        return await deliver(event)
    }

    private func waitingIDs(automatic: Bool) -> [UUID] {
        guard automatic else { return store.events(matching: [.pending, .failed]).map(\.id) }
        return policy.due(resendItems(), now: now())
    }

    /// Splits a pass into requests: fixes, edits and deletions travel up to
    /// `batchSize` at a time, everything else alone and last.
    private func requests(for ids: [UUID]) -> [[UUID]] {
        let events = ids.compactMap(store.event(withId:))
        let batched = events.filter(Self.canBatch).map(\.id)
        let single = events.filter { !Self.canBatch($0) }.map { [$0.id] }
        return stride(from: 0, to: batched.count, by: Self.batchSize).map {
            Array(batched[$0..<min($0 + Self.batchSize, batched.count)])
        } + single
    }

    private static func canBatch(_ event: Event) -> Bool {
        !event.hasBlob && (event.type == .locationStream || event.type.isRevision)
    }

    private var policy: ResendPolicy {
        ResendPolicy(autoSend: settings.autoSend,
                     hasEndpoint: settings.produceURL != nil,
                     network: network(),
                     wifiOnlyLargeAttachments: settings.wifiOnlyLargeAttachments,
                     pausedUntil: pausedUntil)
    }

    private func resendItems() -> [ResendPolicy.Item] {
        let skipped = (bufferedFixIDs?() ?? []).union(heldIDs)
        return store.events(matching: [.pending, .failed])
            .filter { !skipped.contains($0.id) }
            .map {
                ResendPolicy.Item(id: $0.id, createdAt: $0.createdAt, attemptCount: $0.attemptCount,
                                  isRejected: $0.isRejected, attachmentBytes: $0.blobByteCount,
                                  notBefore: nextAttemptAt[$0.id])
            }
    }

    private func scheduleNextPass() {
        guard !isFlushing else { return }   // the running pass schedules when it ends
        nextPass?.cancel()
        nextPass = nil
        guard let date = policy.nextPass(resendItems(), now: now()) else { return }
        let delay = date.timeIntervalSince(now())
        nextPass = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled, let self else { return }
            // Let go of the task first, so rescheduling cannot cancel the uploads it runs.
            self.nextPass = nil
            await self.resendDue()
        }
    }

    // MARK: Delivery

    private enum Outcome {
        case delivered
        /// Refused for good.
        case rejected
        /// Worth another try later.
        case failed
        /// Not attempted.
        case held
    }

    /// Whether an event is still unsent. A capture and an automatic pass can
    /// reach the same event, and it can be deleted while either waits.
    private static func isWaiting(_ event: Event) -> Bool {
        event.isStored && (event.status == .pending || event.status == .failed)
    }

    @discardableResult
    private func deliver(_ event: Event) async -> Outcome {
        guard Self.isWaiting(event) else { return .held }
        guard let endpoint = settings.produceURL else {
            return hold([event], reason: ProducerError.noEndpoint.localizedDescription)
        }
        // Wi-Fi-only gate for large attachments (§4.4) — no backoff, just wait.
        if policy.waitsForWiFi(attachmentBytes: event.blobByteCount) {
            return hold([event], reason: "Waiting for Wi-Fi (attachment over 2 MB)")
        }
        return await exchange([event], hasAttachment: event.hasBlob) {
            try makeRequest(for: event, endpoint: endpoint)
        }
    }

    /// Deliver attachment-less events as one `events` multipart part (PRD §3.1).
    @discardableResult
    private func deliverBatch(_ batch: [Event]) async -> Outcome {
        let events = batch.filter(Self.isWaiting)
        guard !events.isEmpty else { return .held }
        guard let endpoint = settings.produceURL else {
            return hold(events, reason: ProducerError.noEndpoint.localizedDescription)
        }
        let outcome = await exchange(events, hasAttachment: false) {
            try makeBatchRequest(for: events, endpoint: endpoint)
        }
        guard outcome == .rejected, events.count > 1 else { return outcome }

        // The server refuses a batch whole, so send its events one by one to find
        // the one it objects to.
        for event in events where event.isStored { event.isRejected = false }
        for event in events where await deliver(event) == .failed { return .failed }
        return .rejected
    }

    private func hold(_ events: [Event], reason: String) -> Outcome {
        for event in events {
            event.status = .pending
            event.lastError = reason
        }
        store.save()
        return .held
    }

    /// Run one request for `events` and record the result on all of them.
    /// The request runs in a task of its own, so cancelling the caller does
    /// not cancel it: stopping tracking cancels the engine's flush timer, and
    /// a pause or an end waits for the answer to the batch that timer sent.
    private func exchange(_ events: [Event], hasAttachment: Bool,
                          _ buildRequest: () throws -> (URLRequest, Data)) async -> Outcome {
        let carriesFixes = events.contains { $0.type == .locationStream }
        if carriesFixes { fixRequestsInFlight += 1 }
        defer { if carriesFixes { fixRequestAnswered() } }
        for event in events {
            event.status = .sending
            event.lastAttemptAt = now()
            event.isRejected = false
        }
        store.save()

        var outcome = Outcome.failed
        var message: String
        var remoteID: String?
        do {
            let (request, body) = try buildRequest()
            let (data, response) = try await Task { [transport] in
                try await transport(request, body, hasAttachment)
            }.value
            guard let http = response as? HTTPURLResponse else { throw ProducerError.badResponse }
            message = Self.errorMessage(from: data, statusCode: http.statusCode)
            if (200..<300).contains(http.statusCode) {
                outcome = .delivered
                remoteID = events.count == 1 ? Self.parseRemoteID(from: data) : nil
            } else if RetryPolicy.isPermanentRejection(statusCode: http.statusCode) {
                outcome = .rejected
            }
        } catch {
            message = error.localizedDescription
        }

        let remaining = events.filter(\.isStored)
        if outcome == .delivered {
            markSent(remaining, remoteID: remoteID)
        } else {
            registerFailure(remaining, message: message, isRejected: outcome == .rejected)
        }
        return outcome
    }

    /// Lets `fixesAnswered` callers go on once the last request carrying fixes
    /// has its answer. Each checks again, since a pass can start the next
    /// batch before they run.
    private func fixRequestAnswered() {
        fixRequestsInFlight -= 1
        guard fixRequestsInFlight == 0 else { return }
        let waiting = waitingForFixes
        waitingForFixes = []
        for continuation in waiting { continuation.resume() }
    }

    private func markSent(_ events: [Event], remoteID: String?) {
        for event in events {
            event.status = .sent
            event.sentAt = now()
            event.lastError = nil
            event.attemptCount = 0
            if let remoteID { event.remoteID = remoteID }
            nextAttemptAt.removeValue(forKey: event.id)
        }
        store.save()
        stoppedPasses = 0
        pausedUntil = nil
        onDelivered?()
    }

    /// Failure bookkeeping: exponential backoff + jitter (§4.4). Events from one
    /// request share a delay, so they go out as one batch again.
    private func registerFailure(_ events: [Event], message: String, isRejected: Bool) {
        for event in events {
            event.status = .failed
            event.lastError = message
            event.attemptCount += 1
            event.isRejected = isRejected
        }
        let retryAt = now().addingTimeInterval(
            RetryPolicy.delay(forAttempt: events.map(\.attemptCount).max() ?? 0))
        for event in events { nextAttemptAt[event.id] = retryAt }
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
