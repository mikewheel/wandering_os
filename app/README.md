# Event Producer: the iOS capture app

A SwiftUI iPhone app that records timestamped events while you travel: notes, locations, photos, videos, voice memos, Bluetooth data, sensor
readings, AI prompts and trip markers. Each capture is saved on the phone first, then uploaded to the [ingest API](../services/api/README.md).
Captures made offline wait in the Outbox.

It needs iOS 26 and Xcode 26 or later, and has no third-party dependencies. The bundle id is `dev.mbw.BasicEventProducer`.

![From a tap on the phone to an event on the bus](../docs/diagrams/story-capture.svg)

## Entry points

Execution starts in [App/BasicEventProducerApp.swift](BasicEventProducer/App/BasicEventProducerApp.swift). Its `init()` creates one instance of
each service, and every view reads them through SwiftUI's `@Environment`. During `init()`:

- `EventStore` marks uploads that were cut off when the app last stopped as failed.
- `PrivacyZoneStore` fetches the zone list from the server.
- `InboxService` starts its polling timer.

[App/RootView.swift](BasicEventProducer/App/RootView.swift) then shows five tabs:

| Tab | View | Purpose |
| --- | --- | --- |
| Capture | `CaptureHomeView` | Start or end a trip, and open a capture screen. Captures made during a trip carry its id. |
| Outbox | `OutboxView` | Every event with its delivery status, grouped by trip, with "Send all" |
| Inbox | `InboxView` | Replies from the trip bot |
| Blog | `BlogView` | The published trip page in a web view |
| Settings | `SettingsView` | Endpoints, token, upload and tracking options, live mode, privacy zones |

## Source map

| Folder in `BasicEventProducer/` | Contents |
| --- | --- |
| `App/` | App entry point, tab bar, capture menu |
| `Models/` | `Event` (the one SwiftData model), `EventType` and `EventStatus`, `JSONValue` for free-form metadata |
| `Core/` | Storage (`EventStore`, `BlobStore`), upload (`EventProducer`, `BackgroundUploader`, `EnvelopeBuilder`, `BatchPolicy`, `RetryPolicy`), settings, trips, live mode, privacy-zone geometry |
| `Features/Notes`, `Media`, `Audio`, `Bluetooth`, `Sensors`, `LLM` | One capture screen each, with the service that reads the hardware or model |
| `Features/Location` | Single fixes, continuous tracking (`LocationStreamEngine`), tracking profiles, the "Include Location" option on other captures |
| `Features/Trips` | Start, end and "I'm staying here" |
| `Features/PrivacyZones` | Zone map, zone editor, server sync |
| `Features/Outbox`, `Inbox`, `Blog`, `Settings` | The remaining tabs |

[Info.plist](Info.plist) holds the permission prompts and the two background modes, `location` and `bluetooth-central`.

## From capture to upload

1. A capture screen calls `store.create(...)`. [EventStore](BasicEventProducer/Core/EventStore.swift) writes any attachment to disk, adds the trip
   id, timezone offset and device context, and saves an `Event` with status `pending`.
2. The screen calls `producer.trySend(event)`. With auto-send on, [EventProducer](BasicEventProducer/Core/EventProducer.swift) posts the event at
   once. Attachments use a background `URLSession`, so an upload continues while the app is suspended.
3. Any 2xx response marks the event `sent`. Any other result marks it `failed` and stores the server's message as "Last error" on the event's
   detail screen.

The event's UUID is the server's idempotency key, so sending the same event twice is safe.

### Sending and retrying

- Retries are manual. "Send all" sends every `pending` and `failed` event, and the Send button on an event's detail screen sends that one.
- After each failure, "Send all" skips the event for a random delay of up to 5 s, doubling per failure to a 5-minute ceiling
  ([RetryPolicy.swift](BasicEventProducer/Core/RetryPolicy.swift)). Relaunching the app clears the delay.
- Location tracking uploads fixes in batches: at 20 fixes, after 60 s, when another event is captured, and when tracking stops
  ([BatchPolicy.swift](BasicEventProducer/Core/BatchPolicy.swift)). A batch succeeds or fails as a whole.
- With "Wi-Fi only for large attachments" on, attachments over 2 MB stay `pending` on cellular until you send them again on Wi-Fi.
- With auto-send off, captures stay `pending`, except trip-end and trip-summary events.
- With no produce URL, everything stays `pending` and the app works as a local recorder.
- Tracking pauses itself after 5 minutes below 0.5 m/s and resumes on movement.

### HTTP calls

| Call | When | Purpose |
| --- | --- | --- |
| `POST <produce URL>`, multipart part `event` plus optional `attachment` | After each capture | Deliver one event |
| `POST <produce URL>`, multipart part `events` (JSON array) | During tracking, and "Send all" | Deliver up to 20 location fixes |
| `GET <consume URL>?cursor=<id>&limit=50` | On foreground, when the Inbox opens, 2 s after a successful send, every 120 s during a trip | Fetch bot replies |
| `GET`, `PUT …/v1/privacy-zones` | At launch, and after each zone edit | Sync privacy zones |
| `GET`, `POST …/v1/live` | When Settings opens, and when the switch changes | Read, start or stop the [Flink job](../flink/README.md) |
| `GET <blog URL>/?trip=trips/<tripId>` | Blog tab | Show the active trip, or the site home page when no trip is active |

The privacy-zones and live URLs replace the last path segment of the produce URL; Settings has an override for the live one. Requests send the
token as `Authorization: Bearer <token>`, except the Blog page, which receives it as `?token=` and opens in owner mode.

### Wire format

[EnvelopeBuilder.swift](BasicEventProducer/Core/EnvelopeBuilder.swift) builds the event JSON with sorted keys, empty fields omitted and snake_case
type names. Attachments travel in their own multipart part, which carries the filename and MIME type. The contract is defined in
[services/shared](../services/shared/README.md).

```json
{"createdAt":"2026-07-04T14:02:11.006Z","eventId":"7f3a9c1e-2b4d-4f6a-9c1e-2b4d4f6a9c1e","meta":{"height":1536,"width":2048},"schema":1,"text":"Woods Hole harbor","tripId":"c9d1e2f3-a4b5-4c6d-8e9f-0a1b2c3d4e5f","type":"photo","tzOffsetMin":-240}
```

## Privacy zones

A privacy zone marks a place, such as home or a hotel, whose coordinates should stay off the record. Create one by long-pressing the map in
Settings → Privacy zones, with "I'm staying here" during a trip, or by accepting the prompt that follows an overnight stay with tracking on.

| Zone | Location events inside it | Notes, photos, videos, audio and AI prompts inside it |
| --- | --- | --- |
| Without a decoy | Discarded before they are saved, leaving a gap in the route | Saved and sent without coordinates |
| With a decoy point (`maskTo`) | Sent as captured; the server moves them to the decoy wherever they are shown | Same |

- A zone is a circle, or a polygon that takes precedence over the circle. Points on the boundary count as inside.
- The geometry in [PrivacyZone.swift](BasicEventProducer/Core/PrivacyZone.swift) mirrors [zones.ts](../services/shared/src/zones.ts). Change both
  together.
- The app edits names, kinds and radii. Polygons and decoys are written through the API; see the
  [manage-privacy-zones skill](../.claude/skills/manage-privacy-zones/SKILL.md).
- Each edit uploads the whole list with the version it was based on. If another device changed the list first, the server answers 409, and the app
  reloads the list and asks you to repeat the edit.
- The list fetched at launch replaces the one on the phone. Check that an edit synced before closing the app; "Sync now" uploads it again.

## Settings and local data

| Setting | Default | Notes |
| --- | --- | --- |
| Produce, consume and blog URLs | blank | Production values are in [GETTING_STARTED.md](../docs/GETTING_STARTED.md) §7 |
| Bearer token | blank | Create one with `just mint-token`. Stored in `UserDefaults`, outside the Keychain |
| Auto-send, attach device context | on | Device context is battery, thermal state, model and OS version |
| Tracking profile | Stroll | Minimum spacing between fixes: Stroll 12 m, Transit 100 m, Precision 5 m |

Events live in SwiftData. Attachments are files in `Application Support/Blobs`, and the latest 500 bot replies are in
`Application Support/inbox.json`. Settings, trips and zones are in `UserDefaults`.

When you add a property to `Event`, make it optional or give it a default, so existing stores still open. `EventType` raw values are stored with
each event and must stay the same.

## Building and flashing

Connect the iPhone by USB and run one of these from the repo root:

```bash
just flash                    # Release build, install, launch
just flash Debug
WOS_DEVICE=<udid> just flash  # choose the device; list them with `xcrun devicectl list devices`
WOS_XCODE=/Applications/Xcode-beta.app just flash  # build with another Xcode
```

The first time, follow [GETTING_STARTED.md](../docs/GETTING_STARTED.md) §6 to set a signing team, turn on Developer Mode and trust the Mac. The
project names the owner's team, so pick your own under Signing & Capabilities if you use a different Apple ID.

To work in Xcode, open `app/BasicEventProducer.xcodeproj`, select the phone and press Cmd-R. New files under `BasicEventProducer/` join the target
automatically.

## Testing

The unit tests run on a simulator and need no backend. The camera and Bluetooth need a real iPhone.

```bash
xcodebuild test -project app/BasicEventProducer.xcodeproj -scheme BasicEventProducer \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro'
```

When several simulators share a name, use `-destination 'platform=iOS Simulator,id=<udid>'` with an id from `xcrun simctl list devices available`.

| Area | Files in `BasicEventProducerTests/` |
| --- | --- |
| Wire format and batching | `EnvelopeBuilderTests`, `BatchPolicyTests` |
| Privacy zones | `ZoneFilterTests`, `PolygonZoneTests`, `PrivacyZoneStoreTests`, `PrivacyZoneEditorTests`, `PrivacyZoneMapOverlayTests` |
| Location | `LocationServiceTests`, `CaptureLocationPolicyTests` |
| Trips, tabs, live mode | `TripManagerTests`, `OutboxSectioningTests`, `OutboxDeleteConfirmationTests`, `InboxReadStateTests`, `BlogURLTests`, `LiveModeTests` |
| AI prompts | `ModelChoiceTests`, `ReasoningEffortTests`, `AppSettingsLLMTests` |

### Without AWS

To watch uploads arrive, run the mock server on a Mac on the same Wi-Fi:

```bash
python3 tools/mock_server.py   # listens on :8080, prints each event, saves attachments to ./received_blobs/
ipconfig getifaddr en0         # the Mac's address
```

Set the produce URL to `http://<address>:8080/produce`. The mock handles uploads only. If you relaunch the app while it points at the mock, the
phone's privacy-zone list is emptied, and zones stay off until you restore the real URL and relaunch.

## Adding a new capture type

1. Add a case with a label and icon to `EventType` in [EventKind.swift](BasicEventProducer/Models/EventKind.swift), and its wire name to
   [EnvelopeBuilder.swift](BasicEventProducer/Core/EnvelopeBuilder.swift). Extend `EnvelopeBuilderTests`.
2. Write a view in `Features/` that calls `store.create(...)` and then `producer.trySend(...)`.
   [NoteComposerView.swift](BasicEventProducer/Features/Notes/NoteComposerView.swift) is a short example.
3. Add a row between the `capture-rows` markers in [CaptureHomeView.swift](BasicEventProducer/App/CaptureHomeView.swift).
4. Add the permission text the hardware needs to `Info.plist`.

The server rejects unknown types, so deploy the server side first. The [add-an-event-type skill](../.claude/skills/add-an-event-type/SKILL.md) covers
both sides.

## Limits

| Limit | Effect |
| --- | --- |
| 4 MB per attachment | The server answers 413 and the event stays in the Outbox. Photos are reduced to 2048 px JPEGs of about 1–2 MB unless you choose Original. Videos upload as recorded, so most clips longer than a few seconds exceed it. |
| Library photos and videos | They get the time and place you add them, whatever their own date and GPS data say. Use the [import-old-photos skill](../.claude/skills/import-old-photos/SKILL.md) for past trips. |
| On-device AI needs Apple Intelligence | It runs on an iPhone 15 Pro or later. Other phones, including the iPhone 12 Pro, show the reason it is unavailable. The Apple cloud option needs iOS 27 and a build from Xcode 27. |
| Free Apple ID signing | The app stops launching 7 days after it was installed. A paid developer account extends this to a year. |
| Bluetooth Low Energy only | iOS gives apps no access to classic Bluetooth serial or wired UART. Bridge such a device to BLE. |
