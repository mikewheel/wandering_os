# Basic Event Producer — the iOS capture app

This folder is the iPhone app that feeds everything else in Wandering OS. It
captures timestamped events — notes, GPS fixes and continuous location tracks,
photos, videos, voice memos, Bluetooth byte streams, sensor snapshots,
on-device AI chats, and trip start/end markers — saves each one on the phone
first, and uploads it to the backend when it can. If there is no network or no
backend configured, events wait in a local "Outbox" until they can be sent;
no capture is dropped for lack of a connection.

You do not need any iOS experience to follow this guide. The
[glossary below](#ios-concepts-you-need) defines every Apple-specific term
used here.

## How it fits into Wandering OS

The phone is the only producer of field data in the system. It speaks plain
HTTPS to four URLs and knows nothing about what happens behind them (Kafka,
S3, the graph database — all server-side concerns):

| Call | When | Purpose |
| --- | --- | --- |
| `POST <produce URL>` — multipart with a JSON part `event` plus an optional binary part `attachment` | after each capture | deliver one event |
| `POST <produce URL>` — multipart with a JSON-array part `events` | every 60 s / 20 fixes during location tracking | deliver a batch of GPS fixes |
| `GET <consume URL>?cursor=<id>&limit=50` | on foreground, ~2 s after a successful send, every 120 s during a trip | pull bot replies for the Inbox |
| `GET` / `PUT <zones URL>` | at launch, and after any zone edit | sync the privacy-zone list |
| `GET <blog base URL>…` | Blog tab | mirror the published trip page |

All requests carry `Authorization: Bearer <token>` when a token is set, except
the Blog page load, which passes the token as a `?token=` query parameter
instead. The zones URL is derived from the produce URL by swapping the last
path segment
(`…/v1/produce` becomes `…/v1/privacy-zones` —
[PrivacyZoneStore.swift](BasicEventProducer/Features/PrivacyZones/PrivacyZoneStore.swift)).
In production these URLs point at the ingest API and the published blog site;
in development the produce and consume URLs can point at
[tools/mock_server.py](../tools/mock_server.py) (see [Testing](#testing)).

The everyday commands:

```bash
open app/BasicEventProducer.xcodeproj    # edit and run in Xcode (needs a Mac)
just flash                               # build + install + launch on a plugged-in iPhone
xcodebuild test -project app/BasicEventProducer.xcodeproj \
  -scheme BasicEventProducer \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro'   # unit tests
```

Target device: iPhone 12 Pro on iOS 26 (deployment target iOS 26.0, built with
Xcode 26). Bundle id `dev.mbw.BasicEventProducer`. See the
[appendix](#appendix-hardware-limits-of-the-target-phone) for what that
specific phone can and cannot do.

## iOS concepts you need

| Term | One-sentence meaning |
| --- | --- |
| Xcode | Apple's IDE and build system; building for a real iPhone requires a Mac, and the project file is [BasicEventProducer.xcodeproj](BasicEventProducer.xcodeproj). |
| SwiftUI view | A screen (or piece of one) written as a function of state; when the state changes, the view redraws itself automatically. |
| SwiftData model | A Swift class marked `@Model` whose instances are saved automatically to an on-device database; this app has exactly one, [Event](BasicEventProducer/Models/Event.swift). |
| Scene | One instance of the app's user interface (one window, on iPhone); the system reports its phase (active, inactive, background), which the app watches to poll the Inbox when you return to it. |
| UserDefaults | Apple's simple key-value store for small preferences; this app keeps settings, trips, privacy zones, and the inbox cursor there. |
| Info.plist | The app's manifest of declarations: permission usage strings, background modes, and network-security exceptions ([Info.plist](Info.plist)). |
| Background task | Work iOS lets an app continue while off screen; this app declares the `location` and `bluetooth-central` background modes and uses a background `URLSession` (an OS-managed upload that survives the app being suspended) for attachments. |
| Entitlement | A permission flag baked into the app's code signature that unlocks a protected capability (push notifications, HealthKit, and so on); this app needs no custom entitlements — its background modes are plain Info.plist declarations. |
| Provisioning profile | A certificate from Apple that lets one developer's build run on registered devices; a free Apple ID's profile expires after 7 days, a paid one lasts a year (see [Building and flashing](#building-and-flashing)). |
| XCTest | Apple's unit-test framework; the suites live in [BasicEventProducerTests](BasicEventProducerTests/) and run via `xcodebuild test`. |

## The screens

The app is five tabs ([RootView.swift](BasicEventProducer/App/RootView.swift)):

- **Capture** — the home tab: a menu of capture types (note, single location,
  location stream, photo/video, audio, Bluetooth, sensor snapshot, on-device
  LLM), plus a banner showing whether captures push to a backend or stay
  local. Trips live here too: Start Trip (name pre-filled from reverse
  geocoding), End Trip with an optional summary, and an "I'm staying here"
  quick action that creates a lodging privacy zone. Every capture made during
  a trip is stamped with the trip's id.
- **Outbox** — every captured event with its delivery status (pending,
  sending, sent, failed), grouped by trip; a tracking session collapses to one
  row. Tapping an event opens a detail view with a map for location fixes (or
  the full route polyline for a session) and a "Last error" row when a send
  failed. A "Send all" button retries everything eligible.
- **Inbox** — replies from the trip bot, pulled from the consume endpoint and
  rendered as chat cards, with an unread badge on the tab icon.
- **Blog** — an embedded browser view mirroring the published trip page, with
  pull-to-refresh and a LIVE badge while a trip is active. During a trip the
  tab loads `<blog base URL>/?trip=trips/<tripId>` — the query parameter the
  web viewer reads to select a trip — with the owner token appended as a
  `token=` query parameter so the page renders in owner mode. The URL is
  built by [BlogURL.swift](BasicEventProducer/Features/Blog/BlogURL.swift)
  and rendered by
  [BlogView.swift](BasicEventProducer/Features/Blog/BlogView.swift). The
  publishing pipeline behind this tab is integration-tested but no real trip
  has been published yet.
- **Settings** — the produce/consume/blog URLs, the bearer token, behavior
  toggles (auto-send, attach device context, photo quality, Wi-Fi-only for
  large attachments), the location tracking profile (Stroll / Transit /
  Precision — a battery-versus-accuracy choice), and the privacy-zone list
  with its map editor.

## How data flows on the device

![Capture-to-upload data flow](../docs/diagrams/story-capture.svg)

Diagram index, sources, and editable Lucid versions:
[docs/diagrams](../docs/diagrams/README.md)

Every capture takes the same path, online or not:

1. A capture feature (camera, recorder, GPS, …) hands its result to
   [EventStore](BasicEventProducer/Core/EventStore.swift), which writes any
   binary payload to disk, stamps the trip id, timezone offset, and optional
   device context, and saves an `Event` row with status `pending`. The local
   database is the source of truth; "sending" is only a status change on that
   row.
2. If auto-send is on (the default),
   [EventProducer](BasicEventProducer/Core/EventProducer.swift) immediately
   builds the wire envelope and POSTs it as `multipart/form-data`. Attachments
   ride a background `URLSession` so a large upload survives the app being
   suspended.
3. A 2xx response marks the event `sent`. The production endpoint replies
   with `{"eventId", "duplicate", "seq"}`; `duplicate: true` also counts as
   success, because the client-minted event UUID is the server's idempotency
   key — a retried upload of the same event is harmless. The app ignores
   `seq`, a server-side receipt id used by backend consumers
   ([services/api](../services/api/README.md)).

Drain rules:

- **Location streams batch.** Continuous-tracking fixes buffer on the phone
  and upload as one `events` array per 60 seconds, per 20 fixes, or whenever
  any other capture wakes the radio
  ([BatchPolicy.swift](BasicEventProducer/Core/BatchPolicy.swift)).
- **Failures back off.** A failed send stores the server's error message on
  the event and schedules a retry with exponential backoff plus jitter (5 s
  base, 300 s cap, kept in memory only —
  [RetryPolicy.swift](BasicEventProducer/Core/RetryPolicy.swift)).
- **"Send all" drains the rest.** The Outbox button retries every pending or
  failed event whose backoff window has passed: stream fixes in batches of
  20, everything else one at a time.
- **Wi-Fi-only gate.** With the toggle on, attachments over 2 MB wait until
  the network is not cellular/hotspot instead of failing.
- **Offline and local-only mode.** With no backend reachable, events wait in
  the Outbox indefinitely — `pending` when no produce URL is set, `failed`
  (retried with backoff) when sends error. A blank produce URL is the
  deliberate default: the app is fully usable as a local capture tool.
- **Crash recovery.** Rows stuck in `sending` when the process died are
  flipped back to `failed` at the next launch and retried like any other
  failure.

### The wire format

The `event` part is the canonical envelope (schema 1), built by
[EnvelopeBuilder.swift](BasicEventProducer/Core/EnvelopeBuilder.swift) with
sorted keys so the bytes are deterministic, absent fields omitted, and
snake_case type names (`location_stream`, `sensor_snapshot`, `llm_exchange`,
`trip_start`, `trip_end`, `trip_summary`):

```json
{"createdAt":"2026-07-04T14:02:11.006Z","eventId":"7f3a9c1e-2b4d-4f6a-9c1e-2b4d4f6a9c1e","meta":{"height":1536,"width":2048},"schema":1,"text":"Woods Hole harbor","tripId":"c9d1e2f3-a4b5-4c6d-8e9f-0a1b2c3d4e5f","type":"photo","tzOffsetMin":-240}
```

The binary payload (photo, video, audio, Bluetooth dump) travels as a separate
multipart part named `attachment`; its filename and MIME type live on the part
itself. This shape is pinned by a golden-snapshot test
([EnvelopeBuilderTests.swift](BasicEventProducerTests/EnvelopeBuilderTests.swift)).

A note on history: the original v0.1.0 release of this app sent a different
shape — `{id, type, createdAt, text?, metadata?, blob?}` with the binary part
named `blob` and camelCase type names. The backend accepts that legacy shape
forever (golden fixtures in
[services/shared/fixtures](../services/shared/fixtures/) prove it), but the
current app no longer produces it.

## What the app persists

- **`Event`** (the only SwiftData model,
  [Models/Event.swift](BasicEventProducer/Models/Event.swift)) — one row per
  capture: type, timestamp, text, arbitrary JSON metadata, trip stamps, a
  reference to any attachment file (name, MIME type, byte count), and
  delivery bookkeeping (status, attempt count, last error).
- **Attachment files** — binary payloads written to
  `Application Support/Blobs/<uuid>.<ext>`
  ([BlobStore.swift](BasicEventProducer/Core/BlobStore.swift)); events
  reference them by filename.
- **UserDefaults** — settings (URLs, token, toggles), the active and past
  trips, the privacy-zone list and its server version, and the Inbox cursor
  and unread count (trips and zones as small JSON blobs, the rest as plain
  values).
- **Inbox archive** — received bot replies in
  `Application Support/inbox.json`, capped at 500 items.

## Privacy zones on the device

A privacy zone marks a place (home, a friend's flat, a campsite) whose
coordinates must never reach the server. Zones are created from the map editor
(long-press), the "I'm staying here" trip action, or an automatic prompt after
the app detects an overnight stay (at least 6 hours stationary overlapping the
midnight-to-5 a.m. window).

- A zone is a **circle** (center plus radius in meters) or an arbitrary
  **polygon**; a polygon, when present, replaces the circle as the zone's
  shape. Points on the boundary count as inside — when in doubt, drop
  ([PrivacyZone.swift](BasicEventProducer/Core/PrivacyZone.swift)).
- GPS fixes inside a zone are **dropped at capture time**, before they are
  ever stored or queued. What never leaves the phone cannot leak; the visible
  gap in the route is the feature.
- The exception is a zone with a **`maskTo` decoy point**: its fixes do
  upload, because the server relocates them to the decoy location at every
  output layer. Dropping them on-device would defeat the mask.
- The polygon test is a vertex-for-vertex port of the server's
  ([services/shared/src/zones.ts](../services/shared/src/zones.ts)) so client
  and server can never disagree about a boundary fix.
- The zone list syncs with the backend: fetched on launch, pushed in full
  after edits with an `If-Match` version header; a 409 response means another
  device changed the list first, so the app re-pulls the server copy and asks
  you to re-apply the edit.

## Logging in (token entry)

There is no account system or login screen. The backend authenticates with
bearer tokens: an operator mints one with `just mint-token` (see
[docs/GETTING_STARTED.md](../docs/GETTING_STARTED.md)) and pastes it into the
token field in Settings
([SettingsView.swift](BasicEventProducer/Features/Settings/SettingsView.swift)).
The app sends it as an `Authorization: Bearer` header on every API request,
and appends it as a `?token=` query parameter when loading the Blog tab so the
published page renders in owner mode. The token is stored in plain
UserDefaults, not the iOS Keychain; a move to identity-provider login is
planned ([docs/AUTH_IDP_PLAN.md](../docs/AUTH_IDP_PLAN.md)) but not
implemented.

## Building and flashing

"Flashing" here means: build the app and install it on a physical iPhone over
USB.

### `just flash` (recommended)

```bash
just flash                    # Release build → install → launch
just flash Debug              # Debug build
WOS_DEVICE=<udid> just flash  # pin a specific device
```

`just flash` wraps [tools/flash.sh](../tools/flash.sh), which you can also run
directly. One-time prerequisites:

1. Xcode signed into your Apple ID; a team selected under **Signing &
   Capabilities**; a unique bundle id.
2. On the iPhone: Settings → Privacy & Security → **Developer Mode** → on
   (the phone reboots).
3. Plug in via USB and tap **Trust This Computer**.

`devicectl` (Apple's device-control CLI) shifts its output columns between
Xcode versions — if auto-detection misfires, run
`xcrun devicectl list devices`, copy the UDID, and
`export WOS_DEVICE=<udid>`.

**The paid Apple Developer Program ($99/yr) is strongly recommended.** A free
personal team's provisioning profile expires after 7 days — the app stops
launching mid-trip until re-flashed — and caps you at 3 sideloaded apps. Paid
membership gives 1-year profiles.

### Manual Xcode fallback

```bash
open app/BasicEventProducer.xcodeproj
```

Select your iPhone in the run-destination bar (next to the scheme selector),
then press Cmd-R. If signing complains, pick your team under the target's
Signing & Capabilities tab. The full walkthrough (free Apple ID, Developer
Mode, certificate trust, limits) is in
[docs/GETTING_STARTED.md](../docs/GETTING_STARTED.md) §6.

The Xcode project uses synchronized folders: new Swift files placed under
`BasicEventProducer/` are picked up automatically, with no project-file edit.

### Adding a new capture type

Every modality follows the same pattern, so a new one is four small steps:

1. Add a case to `EventType`
   ([Models/EventKind.swift](BasicEventProducer/Models/EventKind.swift)) with
   a label and icon, and its canonical wire name in
   [EnvelopeBuilder.swift](BasicEventProducer/Core/EnvelopeBuilder.swift)
   (extend the golden-snapshot test to match).
2. Build a capture view that calls `store.create(...)` and then
   `producer.trySend(...)`. Shared services (`EventStore`, `EventProducer`,
   settings, trips, zones) are created once in
   [BasicEventProducerApp](BasicEventProducer/App/BasicEventProducerApp.swift)
   and available in any view via SwiftUI's `@Environment`.
3. Add a `NavigationLink` row in
   [CaptureHomeView.swift](BasicEventProducer/App/CaptureHomeView.swift),
   between the `capture-rows` markers.
4. Add any [Info.plist](Info.plist) usage string the capture needs.

## Testing

Unit tests run on a Mac against the iOS simulator — no phone, no backend, no
Docker, no AWS:

```bash
xcodebuild test -project app/BasicEventProducer.xcodeproj \
  -scheme BasicEventProducer \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro'
```

[BasicEventProducerTests](BasicEventProducerTests/) covers the pure logic (no
UI tests):

- `BatchPolicyTests` — flush at 60 s, at 20 fixes, and on any other capture.
- `BlogURLTests` — the Blog tab's URL shape: trip selection via the `?trip=`
  query parameter, token ordering, trailing-slash normalization, and a guard
  that the path never contains a trip segment.
- `EnvelopeBuilderTests` — golden JSON snapshot, canonical type names,
  lowercased ids, timezone offsets, batch arrays.
- `ZoneFilterTests` — circle interior/boundary/exterior, wire round-trip,
  overnight-dwell rules.
- `PolygonZoneTests` — polygon replaces circle, edges and vertices count as
  inside, mask-to zones do not drop, string ids decode.
- `PrivacyZoneStoreTests` — zone-list parsing (wrapped and bare-array
  responses, unparsable zones skipped rather than fatal) and the push body
  shape.
- `TripManagerTests` — trip lifecycle and persistence.

### Manual testing without AWS

Leave the produce URL blank in Settings and every capture stays local in the
Outbox as `pending` — the default fallback. To exercise the full push/pull
loop, run the mock backend on your Mac:

```bash
python3 tools/mock_server.py     # POST /produce, GET /consume on :8080
ipconfig getifaddr en0           # your Mac's LAN IP, for the app's Settings
```

With the phone on the same Wi-Fi, set the app's produce and consume URLs to
`http://<that-ip>:8080/produce` and `/consume`. The mock server prints every
envelope it receives, saves attachments to `./received_blobs/`, and serves a
small canned reply list for the Inbox. It accepts both the canonical multipart
dialect (`event`/`events` + `attachment`) and the legacy v0.1.0 one (`blob`).

Two hardware notes: the camera and Bluetooth need a real device (they no-op or
are limited on the simulator), and [Info.plist](Info.plist) relaxes App
Transport Security so plain-HTTP LAN testing works — tighten that before
shipping anything real.

## Known issues

- **Fixed (July 2026): the Blog tab's trip URL pointed at a page that is
  never published.** The tab used to load `<blog base URL>/trips/<tripId>/`,
  a prefix under which the publishers write only `data.json`, `live.json`,
  and `assets/*` — no `index.html` — so the first published trip would have
  rendered a raw S3 error XML instead of the trip page (never observed only
  because no trip has been published yet). The tab now builds
  `<base>/?trip=trips/<tripId>`, the query parameter the web viewer reads
  ([BlogURL.swift](BasicEventProducer/Features/Blog/BlogURL.swift)); the URL
  shape is pinned by
  [BlogURLTests](BasicEventProducerTests/BlogURLTests.swift), including a
  regression guard that the path never contains a trip segment.
- **Videos over about 4 MB cannot be uploaded.** Photos are downscaled to a
  2048 px JPEG (roughly 1–2 MB) unless you choose Original, but video has no
  equivalent compression or transcoding path. The server rejects attachments
  over 4 MB with an HTTP 413, which the app surfaces in the Outbox event
  detail's "Last error" row. The capture screen's 4 MB warning
  ([MediaCaptureView.swift](BasicEventProducer/Features/Media/MediaCaptureView.swift))
  appears only for original-quality photos — video gets no warning until the
  send fails. Longer clips can be captured and kept locally, but not
  delivered.

## Appendix: hardware limits of the target phone

The target device is an iPhone 12 Pro (A14 chip, LiDAR, barometer, U1
ultra-wideband chip, Lightning port) on iOS 26. The limits you will actually
hit:

- **No Apple Intelligence.** Apple's on-device language model
  (FoundationModels) requires an A17 Pro or M-series chip; the A14 reports
  `deviceNotEligible`. The LLM capture screen ships, shows an unavailable
  banner on this phone, and degrades gracefully — it generates for real on an
  iPhone 15 Pro or newer, or Apple-silicon iPads and Macs. This is a hardware
  gate, not a setting.
- **Bluetooth is BLE-only.** iOS exposes only Bluetooth Low Energy to
  third-party apps; classic Bluetooth serial and wired USB/UART accessories
  require Apple's MFi licensing program. The practical path for external
  hardware is a BLE bridge.
- **Video uploads cap at about 4 MB** with no transcoding — see
  [Known issues](#known-issues).
- **Sensors that work and ship:** motion (accelerometer/gyroscope/
  magnetometer), barometric pressure, pedometer steps, and device telemetry,
  captured as one-shot snapshots. There is no public API for ambient light;
  screen brightness is the available proxy.

### Sensor survey

What the phone's sensors can offer a sideloaded app, and what this app
already captures:

| Sensor / source | Framework | iPhone 12 Pro | Status |
| --- | --- | --- | --- |
| Accel / gyro / magnetometer / attitude | CoreMotion | Yes | Shipped (one-shot, in the sensor snapshot). |
| Barometric pressure + relative altitude | CMAltimeter | Yes (has barometer) | Shipped. |
| Pedometer steps | CoreMotion | Yes | Shipped (needs the Motion usage string, declared). |
| Compass heading | CoreLocation / CoreMotion | Yes | Partial — motion heading only; no true/magnetic heading stream. |
| Device telemetry (battery, proximity, brightness, thermal) | UIKit / ProcessInfo | Yes | Shipped (in the sensor snapshot). |
| On-device speech-to-text | Speech | Yes | Shipped — optional transcript on voice memos. |
| LiDAR depth / room scan | ARKit / RoomPlan | Yes (12 Pro has LiDAR) | Not built. Possible: capture a depth map or RoomPlan `.usdz` model; bigger lift (ARSession / RoomCaptureSession). |
| Camera depth (Portrait / dual-cam) | AVFoundation | Yes | Not built. Possible: attach `AVDepthData` alongside a photo. |
| On-device OCR / object detection on photos | Vision | Yes | Not built. Possible: run text recognition or classification before upload and attach the result as metadata. |
| NFC tag read (NDEF) | CoreNFC | Yes | Not built. Needs an entitlement + usage string. |
| Ambient light | — | No | No public lux API; screen brightness (shipped) is the only proxy. |
| Health data (heart rate, sleep, workouts) | HealthKit | Yes (heart rate needs a Watch) | Not built. Heavy consent model. |
| Local weather | WeatherKit | Yes | Not built. Derived from location, not a sensor; needs a WeatherKit entitlement (included with the paid developer program). |

### Connectivity survey

What a sideloaded app can and cannot talk to. The short version for "connect
external hardware": you cannot touch a wire directly on iOS — the realistic
ingestion paths are BLE (built) or a plain network socket to a device on the
LAN.

| Modality | Feasible? | Reality |
| --- | --- | --- |
| BLE (Bluetooth Low Energy) | Yes | Shipped. Scan/connect/subscribe as a central; full access. |
| Classic Bluetooth serial (RFCOMM/SPP) | No | Requires the MFi Program + ExternalAccessory. Not available to hobby apps. |
| USB / UART / serial to a plugged-in device | Effectively no | iOS has no general USB-serial API; wired accessories need MFi, and the 12 Pro's Lightning port makes this worse than USB-C iPads. Practical answer: bridge the UART device to BLE (e.g. an nRF/ESP32) and use the app's BLE capture. |
| Wi-Fi scanning / nearby SSIDs | No | `NEHotspotHelper` needs a special Apple entitlement not granted to indie apps. Only the *current* SSID is readable, with location permission. |
| TCP/UDP/WebSocket client to another device's stream | Yes | Not built. Network.framework (`NWConnection`) could ingest a LAN device's byte stream with the same capture-to-event pattern as BLE. |
| Bonjour / local-network discovery | Yes | Not built. `NWBrowser` finds services on the LAN (the local-network permission is already declared in [Info.plist](Info.plist)). |
| Multipeer Connectivity | Yes | Not built. Peer-to-peer to nearby iPhones/Macs over Wi-Fi/BLE. |
| Ultra-wideband ranging | Yes (12 Pro has U1) | Not built. `NearbyInteraction` gives distance/direction to another U1 device. |
| Push *receive* (server to app) | Needs a paid account | Real remote push needs APNs + paid Apple Developer membership. The app polls the consume endpoint instead — the sideload-friendly path. |
