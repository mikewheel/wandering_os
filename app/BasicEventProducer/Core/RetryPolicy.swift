import Foundation

/// Exponential backoff with full jitter for per-event retry scheduling (PRD §4.4).
/// Pure logic — the RNG is injectable for tests.
enum RetryPolicy {
    static let baseDelay: TimeInterval = 5
    static let maxDelay: TimeInterval = 300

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
