# Basic Event Producer (iOS)

The Wandering OS field app: captures **timestamped, multi-modal events** on the
edge and either **pushes** them to the produce endpoint (canonical PRD §3.2
envelope) or **stores them locally** as a fallback when no endpoint is
configured or a send fails.

> Target device: **iPhone 12 Pro on iOS 26.5** · deployment target iOS 26.0 ·
> built with **Xcode 26**. Compiles cleanly against the iOS 26.5 SDK
> (0 errors / 0 warnings).

## What it does

| Area | Workflow | Status |
| --- | --- | --- |
| **Trips** | Start Trip (name pre-filled from reverse geocode) → every capture stamped `tripId` + `tzOffsetMin`; End Trip with optional summary → `trip_summary` + `trip_end`. | ✅ |
| **Note** | Longer-form text (a not-so-length-constrained tweet). | ✅ |
| **Location (single)** | One button → one timestamped GPS fix, shown on a map in its detail view. | ✅ |
| **Location (stream)** | Battery-vs-accuracy profiles (Stroll / Transit / Precision) with distance-based capture, auto-camp after 5 min still, and batched upload (one `events` POST per 60 s / 20 fixes). Sessions render as a polyline with stats. | ✅ |
| **Photo / Video** | Camera snapshot or library pick + caption. Photos compress to a 2048 px JPEG by default (Original available, 4 MB cap warning). | ✅ |
| **Audio** | Record a voice memo, optionally transcribe on-device, send it all at once. | ✅ |
| **Bluetooth (BLE)** | Scan/connect a BLE peripheral, capture its notification byte stream. | ✅ |
| **Sensors** | One-shot snapshot of motion / barometer / magnetometer / steps / telemetry. | ✅ |
| **On-device LLM** | Prompt Apple's Foundation Models, push prompt **and** response. | ✅ ⚠️ |
| **Inbox (consume/pull)** | Cursor-based polling of `GET /v1/consume`; bot replies render as chat cards; unread badge. | ✅ |
| **Privacy zones** | home/lodging zones (map long-press, "I'm staying here", overnight auto-prompt); fixes inside a zone are never queued; synced via `PUT /v1/privacy-zones`. | ✅ |
| **Blog tab** | WKWebView mirror of the published trip page (`<base>/trips/<tripId>/`), pull-to-refresh, LIVE badge, owner token injection. | ✅ |

⚠️ **On-device LLM won't generate on an iPhone 12 Pro** — Apple Intelligence
needs an A17 Pro / M-series chip; the A14 reports `.deviceNotEligible`. The
feature ships and degrades gracefully. See
[`../docs/WHATS_MISSING.md`](../docs/WHATS_MISSING.md).

## Deploying to the device

### `tools/flash.sh` (recommended)

```bash
./tools/flash.sh              # Release build → install → launch
./tools/flash.sh Debug        # Debug build
WOS_DEVICE=<udid> ./tools/flash.sh   # pin a specific device
```

One-time prerequisites:

1. Xcode signed into your Apple ID; team selected under **Signing &
   Capabilities**; unique bundle id.
2. iPhone: Settings → Privacy & Security → **Developer Mode** → on (reboots).
3. Plug in via USB, tap **Trust This Computer**.

`devicectl` output columns shift between Xcode versions — if auto-detection
misfires, run `xcrun devicectl list devices`, copy the UDID, and
`export WOS_DEVICE=<udid>`.

**Strongly recommended: the paid Apple Developer Program ($99/yr).** A free
personal team's provisioning profile **expires after 7 days** — the app stops
launching mid-trip until re-flashed — and caps you at 3 sideloaded apps.
Paid = 1-year profiles.

### Manual Xcode fallback

```bash
open app/BasicEventProducer.xcodeproj
```

Select your iPhone in the run-destination bar (next to the scheme selector),
then **⌘R**. If signing complains, pick your team under the target's
Signing & Capabilities tab. Full walkthrough (free Apple ID, Developer Mode,
cert trust, limits): [docs/GETTING_STARTED.md §6](../docs/GETTING_STARTED.md).

## Quick start without a backend

Leave the **Produce endpoint** blank in Settings → every capture is stored
locally and appears in the **Outbox** as `pending`. This is the default
fallback.

### Against the local mock server

```bash
python3 ../tools/mock_server.py               # POST /produce, GET /consume on :8080
ipconfig getifaddr en0                        # your Mac's LAN IP for the app Settings
```

## Backend contract

- **Produce (push):** `POST` `multipart/form-data` with a JSON `event` part —
  the canonical envelope `{schema:1, eventId, type, createdAt, tzOffsetMin,
  tripId, streamSessionId, text, meta}` — plus an optional binary `attachment`
  part. Location-stream fixes batch as an `events` part (JSON array, no
  attachments). `Authorization: Bearer <token>`. `202
  {"eventId","duplicate","seq"}` on success; `duplicate: true` is treated as
  success and the app ignores `seq` (a server-side receipt ULID).
- **Consume (pull):** `GET <consume>?cursor=<ulid>&limit=50` →
  `{items: [envelope…], nextCursor}`. The cursor persists across launches;
  polls fire on foreground, after each successful send, and every 2 min while
  a trip is active.
- **Privacy zones:** `PUT /v1/privacy-zones` (full list, owner token), GET on
  launch. The endpoint is derived from the produce URL
  (`…/v1/produce` → `…/v1/privacy-zones`).

Details: [`../docs/ARCHITECTURE.md`](../docs/ARCHITECTURE.md) ·
[`../docs/PRD.md`](../docs/PRD.md) §3–§4.

## Tests

```bash
xcodebuild test -project app/BasicEventProducer.xcodeproj \
  -scheme BasicEventProducer \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro'
```

`BasicEventProducerTests` covers the pure logic (PRD §15): `BatchPolicy`
(60 s / 20-fix / on-capture flush), `ZoneFilter` (interior/boundary/exterior),
`EnvelopeBuilder` (golden canonical-JSON snapshot), and the `TripManager`
lifecycle. No UI tests.

## Project layout

```
BasicEventProducer.xcodeproj      Xcode 26 project (synchronized folders)
Info.plist                        usage strings, background modes, dev ATS
BasicEventProducer/
  App/                            entry point, root tabs, capture home
  Models/                         Event (SwiftData), EventType, JSONValue, geo accessors
  Core/                           EnvelopeBuilder, TripManager, BatchPolicy, RetryPolicy,
                                  PrivacyZone/ZoneFilter, GeoMath, EventStore, EventProducer,
                                  BackgroundUploader, BlobStore, AppSettings, DeviceContext
  Features/                       Trips, Location (engine + profiles), Media, Audio, Bluetooth,
                                  Sensors, LLM, Inbox, Outbox, PrivacyZones, Blog, Settings
BasicEventProducerTests/          XCTest unit tests (pure logic)
```

## Notes & caveats

- `Info.plist` **relaxes App Transport Security** for local-network HTTP
  testing. Tighten it before shipping anything real.
- Attachment sends ride a background `URLSession`; an upload interrupted by a
  process kill re-queues at next launch (safe — `eventId` is the server's
  idempotency key).
- Camera and BLE need a real device (they no-op/limit on the simulator);
  `CLLocationUpdate.liveUpdates` and CoreMotion behave best on hardware too.
