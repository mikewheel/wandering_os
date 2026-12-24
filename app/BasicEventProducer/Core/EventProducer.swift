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
/// binary `attachment` part of up to 4 MiB. A larger file goes to S3 first,
/// through a link from `/v1/uploads`, and the event then names it in its JSON.
/// A 2xx response marks the event `sent`; anything else keeps it in the outbox.
/// `ResendPolicy` decides what is sent again and when.
@MainActor
@Observable
final class EventProducer {
    /// Carries one request. `fileOf` is the event whose file the body holds,
    /// and nil when it holds none. A request with a file goes through the
    /// background session, which knows it by that id.
    typealias Transport = (_ request: URLRequest, _ body: Data, _ fileOf: UUID?) async throws -> (Data, URLResponse)

    /// Largest file sent inside the produce request. API Gateway hands the
    /// request to Lambda base64-encoded, and Lambda takes 6 MB, so the API
    /// refuses a larger file part. A larger file goes through an upload link.
    static let inlineAttachmentLimit = 4 * 1024 * 1024

    /// "Last error" of an event whose upload the owner cancelled.
    static let uploadCancelledMessage = "Upload cancelled"

    private let settings: AppSettings
    private let store: EventStore

    private(set) var isFlushing = false
    var lastFlushSummary: String?
    /// Attachments on their way to an upload link, by event id.
    private(set) var uploadProgress: [UUID: UploadProgress] = [:]

    /// Set by the app so buffered stream fixes flush as a batch before any other
    /// event goes out (PRD §4.3 — piggyback on the same radio wake).
    @ObservationIgnored var flushBufferedFixes: (() async -> Void)?

    /// Fixes the tracking engine is holding for its next batch. Automatic passes
    /// leave them alone.
    @ObservationIgnored var bufferedFixIDs: (() -> Set<UUID>)?

    /// Fired after each successful delivery — the Inbox polls soon after
    /// (PRD §4.5), catching bot replies without waiting for the timer.
    @ObservationIgnored var onDelivered: (() -> Void)?

    /// Set by the Inbox: fired with the ids of the events whose `event_delete`
    /// the server has accepted. The replies to them leave.
    @ObservationIgnored var onEventsDeleted: (([UUID]) -> Void)?

    /// Set by the app: asks iOS for time to finish a send that no screen waits
    /// for, in case the user leaves the app first.
    @ObservationIgnored var keepAwake: ((_ name: String, _ work: Task<Void, Never>) -> Void)?

    /// Most events the app puts in one `events` request.
    static let batchSize = 20

    /// Failures after which an edit or a deletion goes out alone. The server
    /// answers a batch as a whole, so one that it fails each time would keep
    /// the rest of its batch on the phone.
    private static let failuresBeforeLeavingBatch = 3

    /// Earliest next automatic retry per event (exponential backoff + jitter).
    /// In-memory on purpose: a relaunch retries immediately, which is fine.
    @ObservationIgnored private var nextAttemptAt: [UUID: Date] = [:]
    /// Automatic passes stopped in a row by the network or the server.
    @ObservationIgnored private var stoppedPasses = 0
    @ObservationIgnored private var pausedUntil: Date?
    @ObservationIgnored private var nextPass: Task<Void, Never>?
    /// Events that automatic passes leave alone until they are released.
    @ObservationIgnored private var heldIDs: Set<UUID> = []
    /// Events whose upload the owner cancelled, until a tap sends them again.
    /// A pass or a send that had one in hand before the cancel leaves it out.
    @ObservationIgnored private var cancelledIDs: Set<UUID> = []
    /// Requests carrying fixes the phone took that have no answer yet, and the
    /// callers of `fixesAnswered` waiting for them.
    @ObservationIgnored private var fixRequestsInFlight = 0
    @ObservationIgnored private var waitingForFixes: [CheckedContinuation<Void, Never>] = []
    /// The latest attempt to start each upload that asks for a link, by the
    /// event's id. An attempt that the owner cancelled can still wait for its
    /// answer when a tap on Send starts the next one.
    @ObservationIgnored private var uploadAttempts: [UUID: UUID] = [:]
    /// Requests that carry a file and have no answer yet, by the event's id.
    @ObservationIgnored private var fileRequests: [UUID: Task<(Data, URLResponse), Error>] = [:]
    @ObservationIgnored private let network: () -> NetworkStatus
    @ObservationIgnored private let transport: Transport
    /// Stops the request that carries an event's file, if there is one, also
    /// one made before a relaunch.
    @ObservationIgnored private let cancelRequest: (_ fileOf: UUID) -> Void
    @ObservationIgnored private let uploader: any AttachmentUploading
    @ObservationIgnored private let now: () -> Date

    init(settings: AppSettings,
         store: EventStore,
         network: @escaping () -> NetworkStatus,
         transport: @escaping Transport = EventProducer.urlSessionTransport,
         cancelRequest: @escaping (_ fileOf: UUID) -> Void = { BackgroundUploader.shared.cancel(eventID: $0) },
         uploader: any AttachmentUploading = AttachmentUploader.shared,
         now: @escaping () -> Date = { Date() }) {
        self.settings = settings
        self.store = store
        self.network = network
        self.transport = transport
        self.cancelRequest = cancelRequest
        self.uploader = uploader
        self.now = now
    }

    /// Background session for attachments: an in-flight upload survives suspension.
    nonisolated static func urlSessionTransport(_ request: URLRequest, body: Data,
                                                fileOf: UUID?) async throws -> (Data, URLResponse) {
        if let fileOf {
            try await BackgroundUploader.shared.upload(request, body: body, eventID: fileOf)
        } else {
            try await URLSession.shared.upload(for: request, from: body)
        }
    }

    // MARK: Sending one capture

    /// Try to deliver a freshly-captured event. Respects the auto-send setting.
    func trySend(_ event: Event) async {
        let id = event.id
        if event.type != .locationStream { await flushBufferedFixes?() }
        guard settings.autoSend else { return }        // intentionally left pending
        // A pass can have tried it while the fixes went out. After a failure it waits out its delay.
        if let retryAt = nextAttemptAt[id], retryAt > now() { return scheduleNextPass() }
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
        cancelledIDs.remove(event.id)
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

    /// Returns once no request carrying fixes the phone took is waiting for an
    /// answer, whether a batch, an automatic pass or a tap sent it, so that an
    /// event sent next reaches the server after those fixes. It does not wait
    /// for the route of a workout, which can take many requests.
    func fixesAnswered() async {
        while fixRequestsInFlight > 0 {
            await withCheckedContinuation { waitingForFixes.append($0) }
        }
    }

    // MARK: Sending what is waiting

    /// "Send all": every unsent event, whatever the auto-send setting, its
    /// backoff or an earlier refusal. Only the Wi-Fi rule still applies.
    func flushPending() async {
        cancelledIDs = []
        await runPass(automatic: false)
    }

    /// Send the events that are due. Runs when the app becomes active, when the
    /// network returns, when a backoff ends and when an edit is queued.
    func resendDue() async {
        await runPass(automatic: true)
    }

    /// One request of a pass.
    private struct Request {
        enum Kind {
            /// Edits and deletions of single events.
            case revisions
            /// Points of workouts' routes.
            case route
            case other
        }

        let ids: [UUID]
        let kind: Kind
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
        var queue = requests(for: waiting)
        var outcomes: [Outcome] = []
        // Edits and deletions of single events that this pass has sent. One that failed waits for the next pass.
        var tried: Set<UUID> = []
        while !queue.isEmpty {
            let request = queue.removeFirst()
            if request.kind == .revisions { tried.formUnion(request.ids) }
            // Looked up again each time: an event can be deleted while the pass runs.
            let events = request.ids.compactMap(store.event(withId:))
            let isTripDeletion = events.first?.type == .tripDelete
            let answers = events.count > 1 ? await deliverBatch(events) : [await deliverFirst(of: events)]
            // The deletion of a trip leads every pass, and one that fails each time must not end them all.
            if isTripDeletion { continue }
            outcomes += answers
            if automatic, Self.restWouldFail(after: outcomes) {
                stoppedPasses += 1
                pausedUntil = now().addingTimeInterval(RetryPolicy.delay(forAttempt: stoppedPasses))
                break
            }
            queue = revisionsDue(besides: queue, tried: tried) + queue
            if request.kind == .revisions, answers.last == .serverError { queue = Self.queueAfterFailedRevision(queue) }
            queue = tripDeletionsDue(besides: queue) + queue
        }
        let sent = waiting.filter { store.event(withId: $0)?.status == .sent }.count
        lastFlushSummary = "Sent \(sent) • \(waiting.count - sent) still pending"
    }

    /// The rest of a pass after a server error on an edit or a deletion. The
    /// server may fail them all, and the second error in a row ends the pass, so
    /// the captures go next, or one request of a route when none waits. The other
    /// edits and deletions follow, ahead of the routes.
    private static func queueAfterFailedRevision(_ queue: [Request]) -> [Request] {
        let captures = queue.filter { $0.kind == .other }
        let routes = queue.filter { $0.kind == .route }
        let next = captures.isEmpty ? Array(routes.prefix(1)) : captures
        return next + queue.filter { $0.kind == .revisions } + routes.dropFirst(captures.isEmpty ? 1 : 0)
    }

    /// Whether the next request would most likely fail too, because of the
    /// network, the token or a server that is down. One server error alone can
    /// be the fault of its own request.
    private static func restWouldFail(after outcomes: [Outcome]) -> Bool {
        outcomes.last == .failed || outcomes.filter { $0 != .held }.suffix(2) == [.serverError, .serverError]
    }

    private func deliverFirst(of events: [Event]) async -> Outcome {
        guard let event = events.first else { return .held }
        return await deliver(event)
    }

    private func waitingIDs(automatic: Bool) -> [UUID] {
        guard automatic else { return unsent().map(\.id) }
        return policy.due(resendItems(among: unsent()), now: now())
    }

    /// Pending and failed events that may go out, oldest first.
    private func unsent() -> [Event] {
        store.events(matching: [.pending, .failed]).filter(store.maySend)
    }

    /// Splits a pass into requests. The deletion of a trip goes first, since
    /// the trip's page stays up until the server has it. Edits and deletions of
    /// single events follow, then the fixes the phone took, both up to
    /// `batchSize` at a time, and then the other captures, each alone. Those
    /// whose file goes through an upload link come after the rest, so notes and
    /// photos go before them. The routes of workouts go last, `batchSize`
    /// points at a time, because one route can take 15 requests.
    private func requests(for ids: [UUID]) -> [Request] {
        let events = ids.compactMap(store.event(withId:))
        let fixes = Dictionary(grouping: events.filter { $0.type == .locationStream }, by: \.isPhoneFix)
        let captures = events.filter { !$0.type.isChange && $0.type != .locationStream }
        let groups = [events.filter { $0.type == .tripDelete },
                      events.filter(\.type.isRevision),
                      fixes[true, default: []],
                      captures.filter { !Self.travelsByReference($0) },
                      captures.filter(Self.travelsByReference),
                      fixes[false, default: []]]
        return groups.flatMap { group in
            let batched = group.filter(Self.canBatch)
            let batches = stride(from: 0, to: batched.count, by: Self.batchSize).map {
                Array(batched[$0..<min($0 + Self.batchSize, batched.count)])
            }
            let alone = group.filter { !Self.canBatch($0) }.map { [$0] }
            return (batches + alone).map { Request(ids: $0.map(\.id), kind: Self.kind(of: $0[0])) }
        }
    }

    private static func kind(of event: Event) -> Request.Kind {
        if event.type.isRevision { return .revisions }
        return event.type == .locationStream && !event.isPhoneFix ? .route : .other
    }

    // These two run after every request of a pass, which can be busy for
    // minutes, so each reads its own kind of event alone: a long backlog takes
    // time to read.

    /// Deletions of trips that were confirmed, or became due again, since the
    /// pass made its list.
    private func tripDeletionsDue(besides queue: [Request]) -> [Request] {
        guard !store.trips.waitingDeletions.isEmpty else { return [] }
        return requests(for: due(among: store.tripDeletions(), besides: queue))
    }

    /// Edits and deletions of single events that were made, or became due,
    /// since the pass made its list, without those it has tried.
    private func revisionsDue(besides queue: [Request], tried: Set<UUID>) -> [Request] {
        requests(for: due(among: store.unsentRevisions(), besides: queue).filter { !tried.contains($0) })
    }

    private func due(among events: [Event], besides queue: [Request]) -> [UUID] {
        guard !events.isEmpty else { return [] }
        let queued = Set(queue.flatMap(\.ids))
        return policy.due(resendItems(among: events.filter(isWaiting)), now: now()).filter { !queued.contains($0) }
    }

    private static func canBatch(_ event: Event) -> Bool {
        !event.hasBlob && (event.type == .locationStream
            || (event.type.isRevision && event.attemptCount < failuresBeforeLeavingBatch))
    }

    private var policy: ResendPolicy {
        ResendPolicy(autoSend: settings.autoSend,
                     hasEndpoint: settings.produceURL != nil,
                     network: network(),
                     wifiOnlyLargeAttachments: settings.wifiOnlyLargeAttachments,
                     pausedUntil: pausedUntil)
    }

    private func resendItems(among events: [Event]) -> [ResendPolicy.Item] {
        let skipped = (bufferedFixIDs?() ?? []).union(heldIDs)
        return events
            .filter { !skipped.contains($0.id) }
            .map {
                // Once the file is uploaded, the event alone is left to send.
                ResendPolicy.Item(id: $0.id, createdAt: $0.createdAt, attemptCount: $0.attemptCount,
                                  isRejected: $0.isRejected,
                                  attachmentBytes: $0.attachmentUploadKey == nil ? $0.blobByteCount : nil,
                                  notBefore: nextAttemptAt[$0.id])
            }
    }

    private func scheduleNextPass() {
        guard !isFlushing else { return }   // the running pass schedules when it ends
        nextPass?.cancel()
        nextPass = nil
        guard let date = policy.nextPass(resendItems(among: unsent()), now: now()) else { return }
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
        /// The same, after a 5xx answer.
        case serverError
        /// Not attempted.
        case held
        /// The file is on its way to an upload link. The event stays `sending`
        /// until `uploadFinished`, and the pass goes on with the next one.
        case uploading
    }

    /// Whether an event is still unsent and may go out. A capture and an
    /// automatic pass can reach the same event. While either waits, the event
    /// or its trip can be deleted, or its upload cancelled.
    private func isWaiting(_ event: Event) -> Bool {
        event.isStored && (event.status == .pending || event.status == .failed)
            && !cancelledIDs.contains(event.id) && store.maySend(event)
    }

    @discardableResult
    private func deliver(_ event: Event) async -> Outcome {
        guard isWaiting(event) else { return .held }
        guard let endpoint = settings.produceURL else {
            return hold([event], reason: ProducerError.noEndpoint.localizedDescription)
        }
        // The error of an attempt without a network does not say whether the request
        // left, and the owner can discard a trip's deletion only until it may have.
        if event.type == .tripDelete, !network().isOnline {
            return hold([event], reason: "Waiting for a network connection")
        }
        // Wi-Fi-only gate for large attachments (§4.4) — no backoff, just wait.
        // Once the file is uploaded, the event alone is left to send.
        if event.attachmentUploadKey == nil, policy.waitsForWiFi(attachmentBytes: event.blobByteCount) {
            return hold([event], reason: "Waiting for Wi-Fi (attachment over 2 MB)")
        }
        if event.attachmentUploadKey == nil, let file = Self.fileToUpload(for: event) {
            return await startUpload(of: event, file: file)
        }
        return await exchange([event], fileOf: event.hasBlob && event.attachmentUploadKey == nil ? event.id : nil) {
            try makeRequest(for: event, endpoint: endpoint)
        }
    }

    // MARK: Attachments over the inline limit

    /// The blob file of an event, when it is too large for the produce request.
    /// Its size comes from the disk, because an upload link is signed for an
    /// exact length.
    private static func fileToUpload(for event: Event) -> (url: URL, bytes: Int)? {
        guard let filename = event.blobFilename, let bytes = BlobStore.shared.fileSize(of: filename),
              bytes > inlineAttachmentLimit else { return nil }
        return (BlobStore.shared.url(for: filename), bytes)
    }

    private static func travelsByReference(_ event: Event) -> Bool {
        event.attachmentUploadKey != nil || fileToUpload(for: event) != nil
    }

    /// Whether "Cancel upload" can stop the event's file, which is on its way or
    /// waits for the network. After a relaunch iOS may still hold the request of
    /// an event that launch marked interrupted.
    func canCancelUpload(_ event: Event) -> Bool {
        guard event.isStored, event.hasBlob, event.attachmentUploadKey == nil, store.maySend(event) else { return false }
        return event.status == .sending
            || (event.status == .failed && event.lastError == EventStore.interruptedMessage)
    }

    /// "Cancel upload": stops the upload, and leaves the event in the Outbox
    /// until Send is tapped.
    func cancelUpload(_ event: Event) {
        stopUpload(of: event.id)
        guard event.isStored, event.status != .sent else { return }
        event.status = .failed
        event.lastError = Self.uploadCancelledMessage
        event.isRejected = true
        cancelledIDs.insert(event.id)
        nextAttemptAt.removeValue(forKey: event.id)
        store.save()
    }

    /// Stops any upload of the event's file, inside the produce request or
    /// through a link. The app calls it as an event is removed from the phone.
    func stopUpload(of id: UUID) {
        fileRequests.removeValue(forKey: id)?.cancel()
        cancelRequest(id)
        uploader.cancel(eventID: id)
        uploadProgress[id] = nil
    }

    /// "Delete trip", once the owner has confirmed: queues the `trip_delete`,
    /// stops the trip's uploads and sends the deletion, beside a pass that is
    /// already running. With auto-send off it waits for "Send all". Returns
    /// the send it started, or nil when the trip cannot be deleted.
    @discardableResult
    func deleteTrip(_ tripID: UUID) -> Task<Void, Never>? {
        guard let deletion = store.deleteTrip(tripID) else { return nil }
        stopSending(tripID: tripID)
        return startSend("Delete trip") { await self.trySend(deletion) }
    }

    /// Stops the file uploads of a deleted trip, those that wait for the
    /// network included. Its unsent events stay on the phone, where no pass
    /// and no tap sends them. An upload that went on across a relaunch belongs
    /// to an event that launch marked failed, so every unsent event whose file
    /// is not uploaded has its upload cancelled; the cancel does nothing where
    /// none runs.
    func stopSending(tripID: UUID) {
        for event in store.events(matching: [.pending, .failed, .sending])
        where event.tripId == tripID && event.hasBlob && event.attachmentUploadKey == nil {
            stopUpload(of: event.id)
            if event.status == .sending { event.status = .pending }
        }
        store.save()
    }

    /// The first step for a file over the inline limit: ask `/v1/uploads` for a
    /// link and hand the file to the uploader. The event goes out once
    /// `uploadFinished` reports the file in S3.
    private func startUpload(of event: Event, file: (url: URL, bytes: Int)) async -> Outcome {
        let id = event.id
        let attempt = UUID()
        uploadAttempts[id] = attempt
        defer { if uploadAttempts[id] == attempt { uploadAttempts[id] = nil } }
        event.status = .sending
        event.lastAttemptAt = now()
        event.isRejected = false
        store.save()
        let running = await uploader.activeEventIDs()
        guard awaitsLink(event, in: attempt) else { return .held }
        // Still uploading from an earlier attempt, perhaps before a relaunch.
        if running.contains(event.id) { return .uploading }

        var outcome = Outcome.failed
        var message: String
        do {
            guard let endpoint = settings.uploadsURL else { throw ProducerError.noEndpoint }
            let (request, body) = try makeUploadLinkRequest(for: event, bytes: file.bytes, endpoint: endpoint)
            let (data, response) = try await Task { [transport] in
                try await transport(request, body, nil)
            }.value
            guard let http = response as? HTTPURLResponse else { throw ProducerError.badResponse }
            if (200..<300).contains(http.statusCode) {
                guard let link = try? JSONDecoder().decode(UploadLink.self, from: data) else {
                    throw ProducerError.badResponse
                }
                guard awaitsLink(event, in: attempt) else { return .held }
                let allowsCellular = !settings.wifiOnlyLargeAttachments
                try uploader.start(AttachmentUpload(eventID: event.id, uploadKey: link.uploadKey,
                                                    request: link.request(allowsExpensiveNetworkAccess: allowsCellular),
                                                    file: file.url))
                uploadProgress[event.id] = UploadProgress(sent: 0, total: Int64(file.bytes))
                return .uploading
            }
            message = Self.errorMessage(from: data, statusCode: http.statusCode)
            if RetryPolicy.isPermanentRejection(statusCode: http.statusCode) { outcome = .rejected }
            if http.statusCode >= 500 { outcome = .serverError }
        } catch {
            message = error.localizedDescription
        }
        // A cancel by the owner stays recorded, so the next pass leaves the event alone.
        guard awaitsLink(event, in: attempt) else { return .held }
        registerFailure([event], message: message, isRejected: outcome == .rejected)
        return outcome
    }

    /// Whether the event still waits for the link that `attempt` asks for.
    /// Meanwhile the event may have been removed, its upload stopped and
    /// started again, or its file reported in S3 by an upload from before a
    /// relaunch.
    private func awaitsLink(_ event: Event, in attempt: UUID) -> Bool {
        event.isStored && uploadAttempts[event.id] == attempt
            && event.status == .sending && event.attachmentUploadKey == nil
    }

    /// The uploader's report on a file. A file now in S3 is named in the event,
    /// which goes out next. Any other end is a failure that the next attempt
    /// recovers from with a new link. Returns the send it started.
    @discardableResult
    func uploadFinished(_ result: AttachmentUploadResult) -> Task<Void, Never>? {
        uploadProgress[result.eventID] = nil
        guard let event = store.event(withId: result.eventID), event.status != .sent,
              // the event is already on its way with this file
              !(event.status == .sending && event.attachmentUploadKey != nil) else { return nil }

        let message: String
        switch result.outcome {
        case .answered(let status) where (200..<300).contains(status):
            event.attachmentUploadKey = result.uploadKey
            // Cancelled by the owner meanwhile: the file waits in S3 for a tap on Send.
            guard !event.isRejected else {
                store.save()
                return nil
            }
            event.status = .pending
            store.save()
            return startSend("Send event") {
                await self.deliver(event)
                self.scheduleNextPass()
            }
        case .answered(403):
            // S3 refuses a link after its hour, and earlier once the credentials that signed it
            // expire; a new link clears both. It also refuses every link while the signing role
            // lacks its grant, so the message names the answer only.
            message = "S3 refused the upload (HTTP 403) — will retry with a new link"
        case .answered(let status):
            message = "Upload failed with HTTP \(status) — will retry"
        case .failed(let reason):
            message = reason
        case .cancelled:
            // A cancel by the owner or a deletion is recorded already, and an
            // upload cut off by a force quit was marked interrupted at launch.
            guard event.status == .sending else { return nil }
            message = "Upload stopped — will retry"
        }
        // The owner cancelled it: the event waits for a tap on Send.
        guard !event.isRejected else { return nil }
        registerFailure([event], message: message, isRejected: false)
        scheduleNextPass()
        return nil
    }

    /// The uploader's report on a running upload. Launch marks every sending
    /// event failed, so an event whose upload went on across a relaunch shows
    /// as sending again here, where "Cancel upload" can stop it. A cancelled
    /// or refused event stays as it is.
    func uploadProgressed(eventID: UUID, sent: Int64, total: Int64) {
        guard let event = store.event(withId: eventID) else { return }
        if event.status != .sending {
            guard isWaiting(event), !event.isRejected, event.attachmentUploadKey == nil else { return }
            event.status = .sending
            store.save()
        }
        uploadProgress[eventID] = UploadProgress(sent: sent, total: total)
    }

    private func makeUploadLinkRequest(for event: Event, bytes: Int, endpoint: URL) throws -> (URLRequest, Data) {
        struct LinkRequest: Encodable {
            let eventId: String
            let contentType: String
            let bytes: Int
        }
        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if !settings.authToken.isEmpty {
            request.setValue("Bearer \(settings.authToken)", forHTTPHeaderField: "Authorization")
        }
        // The link is signed for this id, which the event must then carry as it is.
        let body = try JSONEncoder().encode(LinkRequest(eventId: event.wireID,
                                                        contentType: event.blobMIMEType ?? "application/octet-stream",
                                                        bytes: bytes))
        return (request, body)
    }

    /// Deliver attachment-less events as one `events` multipart part (PRD §3.1).
    /// Returns the outcome of each request it made, in order.
    @discardableResult
    private func deliverBatch(_ batch: [Event]) async -> [Outcome] {
        let events = batch.filter(isWaiting)
        guard !events.isEmpty else { return [.held] }
        guard let endpoint = settings.produceURL else {
            return [hold(events, reason: ProducerError.noEndpoint.localizedDescription)]
        }
        var outcomes = [await exchange(events, fileOf: nil) {
            try makeBatchRequest(for: events, endpoint: endpoint)
        }]
        guard outcomes == [.rejected], events.count > 1 else { return outcomes }

        // The server refuses a batch whole, so send its events one by one to find
        // the one it objects to.
        for event in events {
            outcomes.append(await deliver(event))
            if Self.restWouldFail(after: outcomes) {
                // The rest wait for the next pass, and an edit among them that was refused before shows again.
                store.showWaitingEdits()
                store.save()
                break
            }
        }
        return outcomes
    }

    /// Leaves events waiting for an endpoint, the network or Wi-Fi. A refused
    /// or cancelled event comes here only through a tap, which asks for it to
    /// be sent once it can.
    private func hold(_ events: [Event], reason: String) -> Outcome {
        for event in events {
            event.status = .pending
            event.lastError = reason
            event.isRejected = false
        }
        showTargets(ofEditsIn: events)
        store.save()
        return .held
    }

    /// Run one request for `events` and record the result on all of them.
    /// The request runs in a task of its own, so cancelling the caller does
    /// not cancel it: stopping tracking cancels the engine's flush timer, and
    /// a pause or an end waits for the answer to the batch that timer sent.
    private func exchange(_ events: [Event], fileOf: UUID?,
                          _ buildRequest: () throws -> (URLRequest, Data)) async -> Outcome {
        let carriesPhoneFixes = events.contains(where: \.isPhoneFix)
        if carriesPhoneFixes { fixRequestsInFlight += 1 }
        defer { if carriesPhoneFixes { fixRequestAnswered() } }
        // Read now, because the owner can discard an edit, or edit the event, while it is on its way.
        let edits = events.compactMap(EventEdit.init)
        // No edit changes an event that travels in a batch.
        let single = events.count == 1 ? events[0] : nil
        let carried = single.map(ServerValues.init)
        let subjects = Set(edits.map(\.targetID)).union(single.map { [$0.id] } ?? [])
        store.requestLeft(about: subjects)
        defer { store.requestAnswered(about: subjects) }
        // The deletion of a trip travels alone.
        let tripDeletion = events.first { $0.type == .tripDelete }
        let wasUnsent = tripDeletion?.tripDeletionState == .unsent
        // Read now, since the owner can discard a deletion while it is on its way.
        let deletedIDs = events.compactMap(\.deletedEventID)
        for event in events {
            event.status = .sending
            event.lastAttemptAt = now()
            event.isRejected = false
        }
        store.save()

        var outcome = Outcome.failed
        var message: String
        var remoteID: String?
        var isFirstCopy = false
        var uploadMissing = false
        var mayHaveArrived = true
        var wasStopped = false
        do {
            let (request, body) = try buildRequest()
            let answer = Task { [transport] in try await transport(request, body, fileOf) }
            if let fileOf { fileRequests[fileOf] = answer }
            defer {
                wasStopped = answer.isCancelled
                // After a stop, the entry belongs to a request that a tap on Send has made since.
                if let fileOf, !wasStopped { fileRequests[fileOf] = nil }
            }
            let (data, response) = try await answer.value
            guard let http = response as? HTTPURLResponse else { throw ProducerError.badResponse }
            message = Self.errorMessage(from: data, statusCode: http.statusCode)
            mayHaveArrived = RetryPolicy.mayHaveArrived(statusCode: http.statusCode)
            if (200..<300).contains(http.statusCode) {
                outcome = .delivered
                remoteID = events.count == 1 ? Self.parseRemoteID(from: data) : nil
                isFirstCopy = Self.isFirstCopy(answer: data)
            } else if RetryPolicy.isPermanentRejection(statusCode: http.statusCode) {
                outcome = .rejected
            } else if http.statusCode == 409 {
                // `upload_missing`: the uploaded file is gone, for example after 7 days in S3.
                uploadMissing = true
            } else if http.statusCode >= 500 {
                outcome = .serverError
            }
        } catch {
            message = error.localizedDescription
            mayHaveArrived = RetryPolicy.mayHaveArrived(after: error)
        }

        let remaining = events.filter(\.isStored)
        // Removed or stopped meanwhile (`stopUpload`), so the way the request
        // ended says nothing about the network or the server.
        if outcome != .delivered, wasStopped || !remaining.contains(where: { $0.status == .sending }) { return .held }
        if uploadMissing {
            // The next attempt uploads the file again.
            for event in remaining { event.attachmentUploadKey = nil }
        }
        if outcome == .delivered {
            if let tripDeletion { store.removeTrip(deletedBy: tripDeletion) }
            if isFirstCopy, let single, let carried { store.serverStored(single, as: carried) }
            // Before the save: if the app stops in between, the deletion goes out and is reported again.
            if !deletedIDs.isEmpty { onEventsDeleted?(deletedIDs) }
            markSent(remaining, accepting: edits, remoteID: remoteID)
        } else {
            registerFailure(remaining, message: message, isRejected: outcome == .rejected, inBatch: events.count > 1)
        }
        if let tripDeletion {
            if outcome == .failed, wasUnsent, !mayHaveArrived { store.markUnsent(tripDeletion) }
            store.refreshWaitingDeletions()
        }
        return outcome
    }

    /// Lets `fixesAnswered` callers go on once the last request carrying fixes
    /// the phone took has its answer. Each checks again, since a pass can start
    /// the next batch before they run.
    private func fixRequestAnswered() {
        fixRequestsInFlight -= 1
        guard fixRequestsInFlight == 0 else { return }
        let waiting = waitingForFixes
        waitingForFixes = []
        for continuation in waiting { continuation.resume() }
    }

    /// `edits`: those the request carried, an edit discarded meanwhile included.
    private func markSent(_ events: [Event], accepting edits: [EventEdit], remoteID: String?) {
        for event in events {
            event.status = .sent
            event.sentAt = now()
            event.lastError = nil
            event.isRejected = false   // the answer can arrive just after "Cancel upload"
            event.attemptCount = 0
            if let remoteID { event.remoteID = remoteID }
            nextAttemptAt.removeValue(forKey: event.id)
        }
        store.serverAccepted(edits)
        // A refused edit leaves its event once the server has confirmed the event.
        store.showServerValues(of: Set(events.filter { $0.serverValuesJSON != nil }.map(\.id)))
        store.save()
        stoppedPasses = 0
        pausedUntil = nil
        onDelivered?()
    }

    /// Failure bookkeeping: exponential backoff + jitter (§4.4). Events from one
    /// request share a delay, so they go out as one batch again. The refusal of
    /// a batch decides nothing about any one of its events: `deliverBatch`
    /// sends them again one by one.
    private func registerFailure(_ events: [Event], message: String, isRejected: Bool, inBatch: Bool = false) {
        for event in events {
            event.status = .failed
            event.lastError = message
            event.attemptCount += 1
            event.isRejected = isRejected && !inBatch
        }
        let retryAt = now().addingTimeInterval(
            RetryPolicy.delay(forAttempt: events.map(\.attemptCount).max() ?? 0))
        for event in events { nextAttemptAt[event.id] = retryAt }
        if !(isRejected && inBatch) { showTargets(ofEditsIn: events) }
        store.save()
    }

    /// Shows what the edits among these events change, now that they wait or
    /// are refused. The caller saves.
    private func showTargets(ofEditsIn events: [Event]) {
        store.showServerValues(of: Set(events.compactMap(EventEdit.init).map(\.targetID)))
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

        // An uploaded file is named in the envelope and sent no second time.
        if event.attachmentUploadKey == nil,
           let filename = event.blobFilename, let blobData = BlobStore.shared.data(for: filename) {
            appendString("--\(boundary)\r\n")
            appendString("Content-Disposition: form-data; name=\"attachment\"; filename=\"\(filename)\"\r\n")
            appendString("Content-Type: \(event.blobMIMEType ?? "application/octet-stream")\r\n\r\n")
            body.append(blobData)
            appendString("\r\n")
        }

        appendString("--\(boundary)--\r\n")
        return (request, body)
    }

    /// Whether the server had no copy of the event yet. It keeps the first one
    /// that reaches it, and calls any other a duplicate. A copy that follows an
    /// attempt the server noted but could not pass on is called a duplicate
    /// too, although the server keeps that one.
    private static func isFirstCopy(answer data: Data) -> Bool {
        let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        return object?["duplicate"] as? Bool == false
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

extension EventProducer: AttachmentUploadDelegate {}
