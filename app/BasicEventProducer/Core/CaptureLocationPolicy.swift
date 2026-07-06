import Foundation

/// Policy for the "Include Location" toggle on content captures
/// (note/photo/video/audio/LLM): pure decisions, no CoreLocation, so the whole
/// thing is unit-testable (`CaptureLocationPolicyTests`).
///
/// Three rules:
/// 1. **Source** — reuse a fix we already hold when it's fresh enough
///    (≤ `maxFixAge`); only then wake the radio for a one-shot, raced against
///    `oneShotTimeout`. One extra radio wake per capture would blow the §4.9
///    battery budget on a streaming trip.
/// 2. **Privacy** — PRD §4.6 layer (a) extended to content geotags: inside a
///    drop zone the *coordinates* are omitted but the event still sends
///    (unlike location events, where the whole fix is dropped — here the
///    content survives, the position doesn't). Mask zones don't drop
///    client-side; the server relocates them to the decoy.
/// 3. **Merge** — location metadata never clobbers the form's own keys
///    (characterCount, durationSeconds, width/height, model, …).
enum CaptureLocationPolicy {
    /// A fix this fresh is reused instead of waking the radio.
    static let maxFixAge: TimeInterval = 60
    /// A one-shot acquisition gives up after this long — location never
    /// blocks or fails a capture.
    static let oneShotTimeout: TimeInterval = 5

    enum Source: Equatable {
        /// Reuse the fix we already hold — no radio wake.
        case reuse
        /// Request a fresh one-shot fix, bounded by `oneShotTimeout`.
        case oneShot
    }

    /// Where the fix should come from, given the timestamp of the freshest
    /// fix already in hand (`nil` = none). A future timestamp (clock skew) is
    /// at worst brand new, so it counts as fresh.
    static func source(latestFixTimestamp: Date?, now: Date = Date()) -> Source {
        guard let timestamp = latestFixTimestamp,
              now.timeIntervalSince(timestamp) <= maxFixAge else { return .oneShot }
        return .reuse
    }

    /// Whether a fix may be attached to a content event. `ZoneFilter.excludes`
    /// keeps the drop/mask semantics in one place (mirrors the server's
    /// `zoneVerdict`); a `false` here means: send the event, omit the coords.
    static func mayAttach(lat: Double, lon: Double, filter: ZoneFilter) -> Bool {
        !filter.excludes(lat: lat, lon: lon)
    }

    /// Merge location metadata into the form's metadata; on any key collision
    /// the form's value wins.
    static func merged(formMetadata: [String: JSONValue],
                       locationMetadata: [String: JSONValue]) -> [String: JSONValue] {
        formMetadata.merging(locationMetadata) { formValue, _ in formValue }
    }
}
