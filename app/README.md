# Basic Event Producer (iOS)

A barebones iOS app that captures **timestamped, multi-modal events** on the edge
and either **pushes** them to a single configurable API endpoint or **stores them
locally** as a fallback when no endpoint is configured or a send fails.

> Target device: **iPhone 12 Pro on iOS 26.5** · deployment target iOS 26.0 ·
> built with **Xcode 26**. Verified: compiles cleanly against the iOS 26.5 SDK
> (0 errors / 0 warnings).

## What it captures

| Modality | Workflow | Status |
| --- | --- | --- |
| **Note** | Longer-form text (a not-so-length-constrained tweet). | ✅ |
| **Location (single)** | One button → one timestamped GPS fix. | ✅ |
| **Location (stream)** | A switch → repeated fixes on an interval until flipped off. | ✅ |
| **Photo / Video** | Camera snapshot or library pick, with an optional caption. | ✅ |
| **Audio** | Record a voice memo, optionally transcribe on-device, send it all at once. | ✅ |
| **Bluetooth (BLE)** | Scan/connect a BLE peripheral, capture its notification byte stream. | ✅ |
| **Sensors** | One-shot snapshot of motion / barometer / magnetometer / steps / telemetry. | ✅ (bonus) |
| **On-device LLM** | Prompt Apple's Foundation Models, push prompt **and** response. | ✅ ⚠️ |
| **Inbox (consume/pull)** | "Fetch incoming events" from a consume endpoint. | ✅ (stub) |

⚠️ **On-device LLM won't generate on your iPhone 12 Pro** — Apple Intelligence needs
an A17 Pro / M-series chip; the A14 reports `.deviceNotEligible`. The feature ships
and degrades gracefully (and runs for real on eligible devices). See
[`../docs/WHATS_MISSING.md`](../docs/WHATS_MISSING.md).

## Quick start

```bash
open BasicEventProducer.xcodeproj      # set your signing team, pick your iPhone, ⌘R
```

Full device instructions (free Apple ID, Developer Mode, cert trust, limits) are in
[`../docs/FLASHING.md`](../docs/FLASHING.md).

### Try it with no backend
Leave the **Produce endpoint** blank in Settings → every capture is stored locally
and appears in the **Outbox** as `pending`. This is the default fallback.

### Try it against the local mock server
```bash
python3 ../tools/mock_server.py                 # POST /produce, GET /consume on :8080
ipconfig getifaddr en0                        # your Mac's LAN IP for the app Settings
```
The server prints each event's JSON and saves blobs to `./received_blobs/`.

## Backend contract (two endpoints: produce & consume)

- **Produce (push):** `POST` `multipart/form-data` — a JSON `event` part plus an
  optional binary `blob` part. `Authorization: Bearer <token>` if configured. Any
  `2xx` marks the event delivered.
- **Consume (pull):** `GET` returning a JSON array of events (or an object wrapping
  `events`/`messages`). Stubbed for the future Kafka/queue "inbox".

Details + example payload: [`../docs/ARCHITECTURE.md`](../docs/ARCHITECTURE.md).

## Project layout

```
BasicEventProducer.xcodeproj      Xcode 26 project (synchronized folders)
Info.plist                        usage strings, background modes, dev ATS
BasicEventProducer/
  App/                            entry point, root tabs, capture home
  Models/                         Event (SwiftData), EventType, JSONValue
  Core/                           BlobStore, EventStore, EventProducer, AppSettings, DeviceContext
  Features/                       Notes, Location, Media, Audio, Bluetooth, Sensors, LLM, Inbox, Outbox, Settings
docs/                             ARCHITECTURE, WHATS_MISSING, FLASHING
../tools/mock_server.py              zero-dependency local produce/consume server
```

## Docs

- [Architecture & data/transport contract](../docs/ARCHITECTURE.md)
- [What you might be missing — sensors, connectivity & iOS limits](../docs/WHATS_MISSING.md)
- [Flashing to your iPhone](../docs/FLASHING.md)

## Notes & caveats

- `Info.plist` **relaxes App Transport Security** for local-network HTTP testing.
  Tighten it before shipping anything real.
- Sends run on the main actor and load the blob into memory — fine for a test app;
  a background `URLSession` upload queue is the production upgrade.
- Camera and BLE need a real device (they no-op/limit on the simulator).
