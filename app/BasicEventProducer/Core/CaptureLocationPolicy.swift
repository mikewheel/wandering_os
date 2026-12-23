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
///    client-side; the server relocates them to the decoy. While zones may be
///    missing on the phone, every capture goes out without coordinates.
/// 3. **Merge** — location metadata never clobbers the form's own keys
///    (characterCount, durationSeconds, width/height, model, …).
///
/// Pause, resume and end markers (`TripLifecycle`) use the same rules, with a
/// longer wait for a new fix and an accuracy limit on every fix they carry.
enum CaptureLocationPolicy {
    /// A fix this fresh is reused instead of waking the radio.
    static let maxFixAge: TimeInterval = 60
    /// A one-shot acquisition gives up after this long — location never
    /// blocks or fails a capture.
    static let oneShotTimeout: TimeInterval = 5
    /// How long a trip marker waits for a new fix. No screen waits with it,
    /// so it can outlast CoreLocation's own search for a precise fix.
    static let markerFixTimeout: TimeInterval = 15
    /// A trip marker carries no fix vaguer than this: a marker with
    /// coordinates joins the route, and the server does not filter by
    /// accuracy. A Wi-Fi fix passes, a cell-tower fix does not.
    static let maxMarkerAccuracyMeters: Double = 100

    enum Source: Equatable {
        /// Reuse the fix we already hold — no radio wake.
        case reuse
        /// Request a fresh one-shot fix, bounded by `oneShotTimeout`.
        case oneShot
    }

    /// Where the fix should come from, given the timestamp of the freshest
    /// fix already in hand (`nil` = none). A future timestamp (clock skew) is
    /// at worst brand new, so it counts as fresh. `positionHeld` means location
    /// tracking reports that the phone has not moved since that fix, so its
    /// age does not matter.
    static func source(latestFixTimestamp: Date?, positionHeld: Bool = false, now: Date = Date()) -> Source {
        guard let timestamp = latestFixTimestamp else { return .oneShot }
        return positionHeld || now.timeIntervalSince(timestamp) <= maxFixAge ? .reuse : .oneShot
    }

    /// Whether a fix is precise enough for a trip marker. CoreLocation marks
    /// an invalid fix with a negative accuracy.
    static func isAccurateEnoughForMarker(horizontalAccuracy: Double) -> Bool {
        (0...maxMarkerAccuracyMeters).contains(horizontalAccuracy)
    }

    /// Where a trip marker's place comes from: the fix in hand when `source`
    /// would reuse it and it is precise enough for a marker, otherwise a new
    /// fix. The fix in hand needs the check too, because a requested fix of
    /// any accuracy becomes the fix in hand (`LocationService.latest`).
    static func markerSource(latestFixTimestamp: Date, horizontalAccuracy: Double,
                             positionHeld: Bool, now: Date = Date()) -> Source {
        guard isAccurateEnoughForMarker(horizontalAccuracy: horizontalAccuracy) else { return .oneShot }
        return source(latestFixTimestamp: latestFixTimestamp, positionHeld: positionHeld, now: now)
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
