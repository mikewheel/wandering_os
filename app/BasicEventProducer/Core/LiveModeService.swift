import Foundation
import Observation

/// Remote on/off switch for the MSF Flink stream job (PRD §11.2), driving
/// `GET`/`POST /v1/live`. Lets the phone do what used to be a laptop-only
/// `just live-up` / `just live-down`.
///
/// Deliberately WYSIWYG: turning it on and walking away leaves it on — there is
/// no auto-off timer and no trip-end hook. Starting or stopping the job takes a
/// few minutes (MSF spins a small cluster up, and snapshots state on the way
/// down), so a change is fire-and-report: the POST returns the transitional
/// status and this service then polls until the job settles.
@MainActor
@Observable
final class LiveModeService {
    @ObservationIgnored private let settings: AppSettings

    /// Raw MSF ApplicationStatus from the server (RUNNING, READY, STARTING…).
    private(set) var status: String?
    /// The switch position the user sees. Optimistic on tap, then reconciled to
    /// the server on every refresh.
    private(set) var desiredOn = false
    var isBusy = false
    var lastError: String?
    var lastChecked: Date?

    @ObservationIgnored private var settleTask: Task<Void, Never>?

    /// MSF states that mean "the job is up, or on its way up".
    private static let upStates: Set<String> = ["RUNNING", "STARTING"]
    private static let settlePollInterval: Duration = .seconds(12)
    private static let settlePollLimit = 15  // ~3 min ceiling on the settle loop

    init(settings: AppSettings) {
        self.settings = settings
    }

    var hasEndpoint: Bool { settings.liveURL != nil }
    var isRunning: Bool { status == "RUNNING" }
    /// True while MSF is mid-transition (a start or stop is in flight).
    var isTransitioning: Bool { status == "STARTING" || status == "STOPPING" }

    /// Human-readable status line for the Settings row.
    var displayStatus: String { Self.label(for: status) }

    /// Pure mapping from the wire status to the row label (unit-tested).
    static func label(for status: String?) -> String {
        switch status {
        case "RUNNING": return "Running · ~$5.30/day"
        case "STARTING": return "Starting… (a few minutes)"
        case "STOPPING": return "Stopping… (saving a checkpoint)"
        case "READY": return "Stopped · $0/day"
        case .none: return "Unknown — tap refresh"
        case .some(let raw): return raw.capitalized
        }
    }

    // MARK: Requests

    func refresh() async {
        guard let url = settings.liveURL else {
            lastError = "No live endpoint configured."
            return
        }
        isBusy = true
        defer { isBusy = false }
        do {
            apply(try await get(url))
            lastError = nil
            lastChecked = Date()
        } catch {
            lastError = error.localizedDescription
        }
    }

    func setLive(on: Bool) async {
        guard let url = settings.liveURL else {
            lastError = "No live endpoint configured."
            return
        }
        desiredOn = on  // optimistic — the WYSIWYG toggle reflects the tap at once
        settleTask?.cancel()
        isBusy = true
        defer { isBusy = false }
        do {
            apply(try await post(url, desired: on ? "on" : "off"))
            lastError = nil
            lastChecked = Date()
            trackSettling()
        } catch {
            lastError = error.localizedDescription
            // Snap the switch back to the real cloud state — it should mirror
            // the Flink resources, not the change we attempted. Prefer a fresh
            // read; if that also fails, fall back to the last status we knew.
            // Keep the failure message either way (don't route through
            // refresh(), which clears it), so a failed change stays visible.
            if let body = try? await get(url) {
                apply(body)
                lastChecked = Date()
            } else {
                desiredOn = Self.upStates.contains(status ?? "")
            }
        }
    }

    // MARK: Internals

    private func apply(_ body: LiveBody) {
        status = body.status
        desiredOn = Self.upStates.contains(body.status)
    }

    /// After a change, MSF takes minutes to reach the target state. Poll a
    /// bounded number of times so the row advances STARTING→RUNNING (or
    /// STOPPING→READY) on its own, then stop.
    private func trackSettling() {
        settleTask = Task { [weak self] in
            for _ in 0..<Self.settlePollLimit {
                try? await Task.sleep(for: Self.settlePollInterval)
                guard let self, !Task.isCancelled else { return }
                guard self.isTransitioning else { return }
                await self.refreshQuietly()
            }
        }
    }

    /// A refresh that leaves `isBusy` alone, so the background settle loop
    /// doesn't flicker a spinner every 12 s.
    private func refreshQuietly() async {
        guard let url = settings.liveURL else { return }
        if let body = try? await get(url) {
            apply(body)
            lastChecked = Date()
        }
    }

    private struct LiveBody: Decodable {
        let status: String
        let running: Bool
        let billing: String?
    }

    private func get(_ url: URL) async throws -> LiveBody {
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        authorize(&request)
        return try await send(request)
    }

    private func post(_ url: URL, desired: String) async throws -> LiveBody {
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        authorize(&request)
        request.httpBody = try JSONSerialization.data(withJSONObject: ["desired": desired])
        return try await send(request)
    }

    private func authorize(_ request: inout URLRequest) {
        if !settings.authToken.isEmpty {
            request.setValue("Bearer \(settings.authToken)", forHTTPHeaderField: "Authorization")
        }
    }

    private func send(_ request: URLRequest) async throws -> LiveBody {
        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw LiveError.badResponse }
        guard (200..<300).contains(http.statusCode) else {
            throw LiveError.http(http.statusCode, Self.serverMessage(data))
        }
        return try JSONDecoder().decode(LiveBody.self, from: data)
    }

    private static func serverMessage(_ data: Data) -> String? {
        struct ErrBody: Decodable { let error: String? }
        return (try? JSONDecoder().decode(ErrBody.self, from: data))?.error
    }

    enum LiveError: LocalizedError {
        case badResponse
        case http(Int, String?)

        var errorDescription: String? {
            switch self {
            case .badResponse: return "Unexpected response"
            case .http(let code, let message): return message ?? "HTTP \(code)"
            }
        }
    }
}
