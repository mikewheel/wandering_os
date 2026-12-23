import Foundation

/// Exponential backoff with full jitter for per-event retry scheduling (PRD §4.4).
/// Pure logic — the RNG is injectable for tests.
enum RetryPolicy {
    static let baseDelay: TimeInterval = 5
    static let maxDelay: TimeInterval = 300

    /// Statuses that mean the event itself is unacceptable: malformed, too large
    /// or of an unsupported kind. Every other failure (authorization, timeouts,
    /// rate limits, server errors) can clear without changing the event.
    static func isPermanentRejection(statusCode: Int) -> Bool {
        [400, 413, 415, 422].contains(statusCode)
    }

    /// Whether the server may have an event sent alone, after an attempt that
    /// failed with this status. It checks the token and the event before it
    /// stores anything, so a 4xx answer rules that out.
    static func mayHaveArrived(statusCode: Int) -> Bool {
        !(400..<500).contains(statusCode)
    }

    /// The same after an attempt that ended in this error. Without the
    /// server's address or a connection to it, nothing was sent. Any other
    /// error can come after the request has left, with its answer lost.
    static func mayHaveArrived(after error: Error) -> Bool {
        guard let code = (error as? URLError)?.code else { return true }
        return ![.cannotFindHost, .dnsLookupFailed, .cannotConnectToHost].contains(code)
    }

    /// Delay before retry number `attempt` (1-based): random in
    /// `0...min(maxDelay, baseDelay · 2^(attempt-1))` ("full jitter").
    static func delay(forAttempt attempt: Int,
                      random: (ClosedRange<Double>) -> Double = { Double.random(in: $0) }) -> TimeInterval {
        guard attempt > 0 else { return 0 }
        let exponent = min(Double(attempt - 1), 16)   // avoid pow overflow on huge counts
        let ceiling = min(maxDelay, baseDelay * pow(2, exponent))
        return random(0...ceiling)
    }
}
