# Architecture

A deliberately small, uniform pipeline: every modality becomes an **`Event`**,
which is persisted locally and then (optionally) pushed to one endpoint.

```
 Capture UI ──▶ EventStore.create() ──▶ SwiftData (outbox)
 (per modality)      │                       │
                     ├─ writes blob ─▶ BlobStore (Application Support/Blobs)
                     └─ stamps device context
                                             │
                         EventProducer.trySend() / flushPending()
                                             │
                          ┌──────────────────┴───────────────────┐
                   produce URL set?                        no URL / failure
                          │                                       │
              multipart POST /produce                    stays `pending`
                          │                                  (local fallback)
                    2xx → `sent`                        retry from Outbox tab
```

## The unified event model

`Event` (SwiftData `@Model`, see [`Models/Event.swift`](../app/BasicEventProducer/Models/Event.swift)):

| Field | Meaning |
| --- | --- |
| `id` | UUID, unique |
| `createdAt` | capture timestamp |
| `type` | `note`/`location`/`locationStream`/`photo`/`video`/`audio`/`bluetooth`/`sensorSnapshot`/`llm` |
| `status` | `pending` → `sending` → `sent` / `failed` |
| `text` | note body, caption, LLM prompt, transcript, … |
| `metadataJSON` | arbitrary structured data as a JSON object (see `JSONValue`) |
| `blobFilename` / `blobMIMEType` / `blobByteCount` | on-disk binary payload reference |
| `lastAttemptAt` / `lastError` / `remoteID` / `sentAt` | delivery bookkeeping |

Metadata uses a small `Codable` `JSONValue` enum so any modality can attach typed
key/values (lat/lon, sensor readings, LLM response, device context) without a rigid
per-type schema.

**Blobs live on disk, not in the database.** Images/video/audio/BLE dumps are
written to `Application Support/Blobs/<uuid>.<ext>` and referenced by filename, so
the SwiftData store stays tiny and large media never bloats it.

## Transport contract (produce / push)

`EventProducer` POSTs `multipart/form-data` with:

- an **`event`** part (`Content-Type: application/json`) — the `EventEnvelope`:

  ```json
  {
    "id": "…", "type": "photo", "createdAt": "2026-07-01T12:00:00.000Z",
    "text": "optional caption",
    "metadata": { "width": 4032, "height": 3024, "device": { "model": "iPhone13,3", … } },
    "blob": { "field": "blob", "filename": "…jpg", "mimeType": "image/jpeg", "byteCount": 812345 }
  }
  ```

- an optional **`blob`** part carrying the raw bytes (only when the event has one).

If `authToken` is set it is sent as `Authorization: Bearer <token>`. A `2xx` marks
the event `sent` (and records any `id`/`offset` from the JSON response as
`remoteID`); anything else keeps it in the outbox to retry.

This shape is validated by [`tools/mock_server.py`](../tools/mock_server.py).

## Fallback semantics (the important part)

- **No produce URL** → captures are saved and left `pending`. This is the default
  and the general fallback.
- **Auto-send off** (Settings) → captured but not sent until you flush.
- **Send fails** (offline, 5xx, bad URL) → `failed`, retryable.
- The **Outbox** tab lists everything with status and a **Send all** button that
  retries every `pending`/`failed` event.

## Consume contract (pull / inbox — stub)

`InboxService` GETs the consume URL and accepts either a JSON **array** of events or
an **object** wrapping `events`/`messages`. It's schema-flexible on purpose so it
can later sit in front of a Kafka topic or message queue ("fetch all incoming
events"). Today it just displays them.

## Dependency wiring

`AppSettings`, `EventStore`, `EventProducer`, `LocationService` and `InboxService`
are created once in [`BasicEventProducerApp`](../app/BasicEventProducer/App/BasicEventProducerApp.swift)
and injected via SwiftUI's `@Environment` (Observation). `LocationService` is
app-scoped so a tracking session survives navigation; capture-only services
(audio, bluetooth, sensors, llm) are created per-screen.

## Adding a new modality

1. Add a case to `EventType` (+ label/icon).
2. Build a capture view that calls `store.create(type:…)` then `producer.trySend(…)`.
3. Add a `NavigationLink` row in `CaptureHomeView` (between the capture-rows markers).
4. Add any Info.plist usage string it needs.

Because the project uses Xcode's **synchronized folders**, new Swift files under
`BasicEventProducer/` are picked up automatically — no project-file edits.
