import Foundation

/// Decides when buffered location-stream fixes flush as one `events` batch
/// (PRD §4.3): every 60 s, at 20 fixes, or immediately when any other event is
/// captured. Pure logic — unit-tested in `BatchPolicyTests`.
struct BatchPolicy: Equatable {
    /// Flush when the buffer reaches this many fixes.
    var maxFixes: Int = 20
    /// Flush when the oldest buffered fix has waited this long, in seconds.
    var maxInterval: TimeInterval = 60

    /// What just happened, prompting a flush decision.
    enum Trigger {
        /// A fix was appended to the buffer.
        case fixBuffered
        /// The periodic timer fired.
        case timerTick
        /// A non-stream event was captured — piggyback on its radio wake.
        case otherEventCaptured
    }

    /// Whether the buffer should flush now. An empty buffer never flushes.
    func shouldFlush(trigger: Trigger,
                     bufferedCount: Int,
                     oldestBufferedAt: Date?,
                     now: Date = Date()) -> Bool {
        guard bufferedCount > 0 else { return false }
        switch trigger {
        case .otherEventCaptured:
            return true
        case .fixBuffered, .timerTick:
            if bufferedCount >= maxFixes { return true }
            if let oldestBufferedAt, now.timeIntervalSince(oldestBufferedAt) >= maxInterval { return true }
            return false
        }
    }
}
