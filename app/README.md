# Event Producer: the iOS capture app

A SwiftUI iPhone app that records timestamped events while you travel: notes, locations, photos, videos, voice memos, Bluetooth data, sensor
readings, AI prompts and trip markers. It also imports the workouts an Apple Watch records during a trip. Each capture is saved on the phone
first, then uploaded to the [ingest API](../services/api/README.md).
Captures made offline wait in the Outbox and go out when the network returns.

It needs iOS 26 and Xcode 26 or later, and has no third-party dependencies. The bundle id is `dev.mbw.BasicEventProducer`.

![From a tap on the phone to an event on the bus](../docs/diagrams/story-capture.svg)

## Entry points

Execution starts in [App/BasicEventProducerApp.swift](BasicEventProducer/App/BasicEventProducerApp.swift). Its `init()` creates one instance of
each service, and every view reads them through SwiftUI's `@Environment`. During `init()`:

- `EventStore` marks uploads that were cut off when the app last stopped as failed, and clears edits and deletions that were delivered.
- `AttachmentUploader` reconnects to its background session, so file uploads that ended while the app was not running report to
  `EventProducer`.
- `PrivacyZoneStore` syncs the zone list with the server.
- `ConnectivityMonitor` starts watching the network.
- `InboxService` starts its polling timer.
- `WorkoutImporter` starts watching Health for new workouts, when the workout import is on.

[App/AppDelegate.swift](BasicEventProducer/App/AppDelegate.swift) receives iOS's wake-up when the uploads of a closed app finish, and passes
it to `AttachmentUploader`.

[App/RootView.swift](BasicEventProducer/App/RootView.swift) then shows five tabs. Each time the app comes to the foreground, it
resends what is due, syncs privacy zones, polls for replies and imports new workouts.

| Tab | View | Purpose |
| --- | --- | --- |
| Capture | `CaptureHomeView` | Start, pause, resume or end a trip, and open a capture screen. Captures made during a trip carry its id. |
| Outbox | `OutboxView` | Every event with its delivery status, grouped by trip, with "Send all". Edit or delete an event from its detail screen. |
| Inbox | `InboxView` | Replies from the trip bot |
| Blog | `BlogView` | The published trip page in a web view, with videos playing inside the page |
| Settings | `SettingsView` | Endpoints, token, upload and tracking options, live mode, privacy zones, Apple Watch workouts |

## Source map

| Folder in `BasicEventProducer/` | Contents |
| --- | --- |
| `App/` | App entry point, app delegate, tab bar, capture menu |
| `Models/` | `Event` (the one SwiftData model), `EventType` and `EventStatus`, which types can be edited or deleted, `JSONValue` for free-form metadata |
| `Core/` | Storage (`EventStore`, `BlobStore`), upload (`EventProducer`, `BackgroundUploader`, `AttachmentUploader`, `BackgroundTime`, `EnvelopeBuilder`, `BatchPolicy`, `ResendPolicy`, `RetryPolicy`, `ConnectivityMonitor`), settings, trips, live mode, privacy-zone geometry |
| `Features/Notes`, `Media`, `Audio`, `Bluetooth`, `Sensors`, `LLM` | One capture screen each, with the service that reads the hardware or model. `Media` also prepares videos (`VideoOptimizer`, `VideoLength`) |
| `Features/Location` | Single fixes, continuous tracking (`LocationStreamEngine`), tracking profiles, the "Include Location" option on other captures |
| `Features/Trips` | Start, pause, resume and end (`TripLifecycle`), and "I'm staying here" |
| `Features/PrivacyZones` | Zone map, zone editor, server sync (`PrivacyZoneStore`, and the merge in `ZoneSync`) |
| `Features/Workouts` | Apple Watch workout import: the HealthKit reads, the importer, the rules for trips and route points, the Settings section |
| `Features/Outbox`, `Inbox`, `Blog`, `Settings` | The remaining tabs |

[Info.plist](Info.plist) holds the permission prompts and the two background modes, `location` and `bluetooth-central`.
[BasicEventProducer.entitlements](BasicEventProducer.entitlements) grants HealthKit and its background delivery.

## From capture to upload

1. A capture screen calls `store.create(...)`. [EventStore](BasicEventProducer/Core/EventStore.swift) writes any attachment to disk, adds the trip
   id, timezone offset and device context, and saves an `Event` with status `pending`. Videos are prepared before this step (see
   [Photo and video quality](#photo-and-video-quality)).
2. The screen calls `producer.submit(event)` and closes. With auto-send on, [EventProducer](BasicEventProducer/Core/EventProducer.swift) posts the
   event in a task of its own and asks iOS for background time to finish it ([BackgroundTime.swift](BasicEventProducer/Core/BackgroundTime.swift)).
   The size of the attachment file on disk decides how it travels:
   - Up to 4 MiB, inside the produce request, through a background `URLSession` (`BackgroundUploader`). An attachment sent offline shows as
     "Sending…" in the Outbox until the network returns.
   - Over 4 MiB, in two steps. The app asks `POST …/v1/uploads` for a link, and
     [AttachmentUploader](BasicEventProducer/Core/AttachmentUploader.swift) PUTs the file straight from disk to S3 in a second background
     session. When that upload succeeds, the event goes out naming the file's `uploadKey`, without the file. The Outbox and the event's detail
     screen show "Uploading 42% of 86 MB" meanwhile. Offline, the link request fails at once, so the event shows as failed with the network
     error until the network returns.
3. Any 2xx response marks the event `sent`. Any other result marks it `failed` and stores the server's message as "Last error" on the event's
   detail screen.

The event's UUID is the server's idempotency key, so sending the same event twice is safe. The detail screen shows it as "Event ID", in the
lowercase form the server and its logs use.

### Sending and retrying

- Unsent events are resent automatically when the app comes to the foreground, when the network returns or moves from cellular to Wi-Fi, and
  when a retry delay ends while the app is running. [ResendPolicy.swift](BasicEventProducer/Core/ResendPolicy.swift) picks the events.
- After each failure the event waits a random delay of up to 5 s, doubling per failure to a 5-minute ceiling
  ([RetryPolicy.swift](BasicEventProducer/Core/RetryPolicy.swift)). Relaunching the app clears the delay.
- An automatic pass stops at the first network or server failure, and the whole queue waits before the next pass.
- The server's answer decides what happens next:

  | Answer | Automatic resend |
  | --- | --- |
  | 400, 413, 415, 422, from produce or from `/v1/uploads` | No. The event is at fault, and its detail screen says the server refused it. |
  | 403 from S3 on the file upload, most often an expired link | Yes, after the delay, with a new link |
  | 409 `upload_missing` from produce: the uploaded file is gone | Yes, after the delay; the file is uploaded again first |
  | Any other error, or no answer | Yes, after the delay |

- "Send all" sends every `pending` and `failed` event at once, including those waiting out a delay and those the server refused. The Send button
  on an event's detail screen sends that one.
- A file upload continues while the app is suspended, and after iOS ends the app; iOS wakes the app when it finishes, and the event goes out.
  At launch the app marks every event that was sending as failed, and an event whose upload is still running shows as sending again at the
  upload's next progress report. Force-quitting the app cancels the upload, and the next launch starts it again from the first byte. A failed
  produce request after a successful upload is retried without uploading the file again.
- "Cancel upload" on the detail screen stops a file upload and marks the event failed. It waits for Send or "Send all", which upload the file
  from the start. Deleting the event also cancels its upload.
- Within a pass, events whose file goes through an upload link come last, so a long upload does not hold back notes and photos.
- Location tracking uploads fixes in batches: at 20 fixes, after 60 s, when another event is captured, and when tracking stops
  ([BatchPolicy.swift](BasicEventProducer/Core/BatchPolicy.swift)). A batch succeeds or fails as a whole; the events of a refused batch are then
  sent one at a time.
- With "Wi-Fi only for large attachments" on, attachments over 2 MB stay `pending` on cellular and go out on Wi-Fi.
  "Send all" respects this too. A file upload that started on Wi-Fi waits while the phone is on cellular, and once the file is uploaded the
  event itself goes out on any network. An upload keeps the network rule it started with, so after the toggle is turned off, "Cancel upload"
  and then Send restart a waiting upload on cellular, from the first byte.
- With auto-send off, captures stay `pending` until you send them, and nothing is resent automatically. Trip-end and trip-summary events are still
  sent once. Turning auto-send on sends the backlog.
- With no produce URL, everything stays `pending` and the app works as a local recorder.
- Tracking pauses itself after 5 minutes below 0.5 m/s and resumes on movement.

### Editing and deleting

Changes to an event that may have reached the server travel as events of their own, through the same Outbox. The event's `meta.targetEventId` names
the event being changed.

| Event | Edit | Delete |
| --- | --- | --- |
| No upload tried yet | Changes the copy on the phone | Removes the only copy |
| Sent, or tried and unconfirmed | Sends `event_edit` with the full new text | "Delete everywhere" sends `event_delete`; "Remove from this phone" leaves the published page alone |

- Text can be edited on notes, locations, photos, videos, voice memos, workouts, trip names and trip summaries.
- Every type can be deleted except a trip's start and end.
- Edits and deletions change the published page and the AI tools. The S3 archive keeps the original.
- Unsent ones are listed under "Edits and deletions" at the top of the Outbox. Discarding one there cancels it.
- Deleting a tracking session sends one `event_delete` per fix, in batches of 20.

[EventRevisions.swift](BasicEventProducer/Models/EventRevisions.swift) holds these rules and mirrors
[revisions.ts](../services/shared/src/revisions.ts), as the website's owner mode does in
[ownerRules.ts](../web/src/lib/ownerRules.ts). Change all three together.

### Pausing and ending a trip

[TripLifecycle.swift](BasicEventProducer/Features/Trips/TripLifecycle.swift) pauses, resumes and ends the trip for the Capture tab and the End sheet.

- Pausing sends `trip_pause` and stops location tracking. Resuming sends `trip_resume` and restarts tracking if it was on.
- Ending sends `trip_summary` when a summary was written, then `trip_end`, and stops tracking. The End sheet closes at once.
- A pause or an end waits until the server has answered the fixes that tracking still held and any fixes already on their way. The app asks
  iOS for background time to finish, because tracking no longer keeps it running.
- The order matters for `trip_end`: the live-publisher rebuilds the page on it and skips rebuilds for the next 45 s, so fixes that arrive in
  that time show only after a later rebuild or the final "Re-publish". Fixes can still arrive after the marker in two cases:
  - fixes whose send failed go out again after their backoff;
  - with auto-send off, the fixes stay `pending` until you send them, while `trip_end` goes out at once.
- Tracking switched on with no trip active runs until you switch it off.
- The pause survives a relaunch. Captures made meanwhile still belong to the trip, and tracking stays off until you resume.

The pause, resume and end markers are saved at the tap with the tap's time, and carry the phone's place when one can be had. Every place a
marker carries is accurate to 100 m, so a vaguer fix in hand counts as no fix:

| At the tap | Place on the marker |
| --- | --- |
| The newest fix in hand is at most 60 s old | That fix |
| Tracking is camped, or CoreLocation reports the phone at rest | The newest fix, whatever its age |
| Anything else: tracking off, a resume, an older fix while moving | A new fix, if one arrives within 15 s and is accurate to 100 m |
| The fix is inside a privacy zone that drops coordinates | None |

- Automatic sends leave the marker alone until its place is known and the last fixes are sent, with no screen waiting. A summary waits with
  its `trip_end` and goes out just before it. "Send all" sends them at once, without the place.
- The End sheet requests a fix as it opens when a marker would need one, so the fix is usually in hand by the tap.
- The fix's own time is in the marker's `meta.timestamp`. A held fix can be hours older than the marker, and a requested one up to 15 s newer.
- The marker goes out without a place when location is denied, when no fix arrives within 15 s, when the fix is vaguer than 100 m, and when a
  capture with "Include Location" or "I'm staying here" takes over the request meanwhile (`LocationService` serves one request at a time).
- "I'm staying here" asks again when a marker or the End sheet takes over its request, so the lodging zone still gets its fix. When it gets
  none, an alert says that no zone was created.

### Photos and videos from the library

A library item is saved with the date, timezone offset and GPS position stored in its file. The capture screen shows the date, place and trip before
you send.

| Missing or withheld | Result |
| --- | --- |
| Date | The current time |
| Timezone offset | The phone's timezone on that date |
| GPS position | No location |
| Position inside a privacy zone without a decoy the server has had for two minutes, or "Include Location" off | No location, and the position is removed from the uploaded file |

The trip is the one that was under way on that date, or none. Captures made with the camera use the current time, place and trip.
[MediaOrigin.swift](BasicEventProducer/Features/Media/MediaOrigin.swift) reads the file, and
[LibraryCapturePlan.swift](BasicEventProducer/Features/Media/LibraryCapturePlan.swift) decides what the event gets.

A clip longer than a minute is refused when it is picked, with its length and a hint to trim it in Photos.

### Photo and video quality

Settings → Media quality decides what a photo or video becomes before it is stored.

| Media quality | Photo | Video |
| --- | --- | --- |
| Optimized (default) | A 2048 px JPEG at quality 0.8, about 1–2 MB | A 1280×720 H.264 and AAC MP4 with the frame at 0.5 s as cover art, up to about 56 MB a minute. The file carries no location, device details or capture date. The capture screen shows "Preparing video…" while it converts. |
| Original | A full-resolution JPEG at quality 0.95, up to 50 MB | The file as recorded, up to 250 MB: HEVC in a QuickTime movie from an iPhone camera. A library clip whose place must not be sent loses its location and keeps its make, model, software and creation date. |

- [VideoOptimizer.swift](BasicEventProducer/Features/Media/VideoOptimizer.swift) exports with `AVAssetExportPreset1280x720`, moov first and
  `.forSharing()`, and sets the cover art as the file's only metadata. A clip with no frame to show gets an encoding-tool tag naming the app
  in its place, because an export given no item at all writes the source's creation date. It writes through AVFoundation's M4V writer: an
  MP4 marked `M4V ` and compatible with `isom` and `mp42`, named `.mp4` and sent as `video/mp4`. On iOS only that writer stores cover art as
  an iTunes `covr` item, the form the [publisher's media cleaner](../services/publisher/README.md#voice-notes-and-videos) reads as a poster; the plain
  MP4 writer stores a `udta/thmb` box.
- The publisher's media cleaner copies H.264 video and refuses HEVC, so an Optimized clip is in the form it accepts and an HEVC original is
  not. A refused clip shows on its page as a text card with its caption.
- Clips run up to a minute ([VideoLength.swift](BasicEventProducer/Features/Media/VideoLength.swift)). The camera stops recording at 60 s.
- Videos recorded in the app are not saved to Photos, so with Optimized the 720p upload is the only copy.
- Voice notes stop at 30 minutes, about 14 MB at 62 kbit/s, and the recorder shows the limit beside its clock.

### HTTP calls

| Call | When | Purpose |
| --- | --- | --- |
| `POST <produce URL>`, multipart part `event` plus an `attachment` part of up to 4 MiB | After each capture, and on each resend | Deliver one event |
| `POST <produce URL>`, multipart part `event` naming `attachment.uploadKey`, no file part | After the event's file reached S3 | Deliver one event whose file is over 4 MiB |
| `POST …/v1/uploads`, JSON `{eventId, contentType, bytes}` | Before an attachment over 4 MiB goes out | Get a presigned link for the file |
| `PUT <link>` with the headers the link names, from the file on disk | Right after, in a background session | Upload the file to S3 |
| `POST <produce URL>`, multipart part `events` (JSON array), no file parts | During tracking, and when unsent events go out | Deliver up to 20 location fixes, edits or deletions |
| `GET <consume URL>?cursor=<id>&limit=50` | On foreground, when the Inbox opens, 2 s after a successful send, every 120 s during a trip | Fetch bot replies |
| `GET`, `PUT …/v1/privacy-zones` | At launch, on foreground, when the network returns, and after each zone edit | Sync privacy zones |
| `GET`, `POST …/v1/live` | When Settings opens, and when the switch changes | Read, start or stop the [Flink job](../flink/README.md) |
| `GET <blog URL>/?trip=trips/<tripId>` | Blog tab | Show the active trip, or the site home page when no trip is active or the server holds the trip's page |

The privacy-zones, uploads and live URLs replace the last path segment of the produce URL; Settings has an override for the live one. Requests send
the token as `Authorization: Bearer <token>`, except the PUT to S3, which the link's signature authorizes, and the Blog page, which receives it as
`?token=` and opens in owner mode.

### Wire format

[EnvelopeBuilder.swift](BasicEventProducer/Core/EnvelopeBuilder.swift) builds the event JSON with sorted keys, empty fields omitted and snake_case
type names. An attachment of up to 4 MiB travels in its own multipart part, which carries the filename and MIME type. The contract is defined in
[services/shared](../services/shared/README.md).

```json
{"createdAt":"2026-07-04T14:02:11.006Z","eventId":"7f3a9c1e-2b4d-4f6a-9c1e-2b4d4f6a9c1e","meta":{"height":1536,"width":2048},"schema":1,"text":"Woods Hole harbor","tripId":"c9d1e2f3-a4b5-4c6d-8e9f-0a1b2c3d4e5f","type":"photo","tzOffsetMin":-240}
```

A larger file is uploaded first and named in the `attachment` member, and the request has no file part:

```json
{"attachment":{"uploadKey":"uploads/0b6e2f4a-8c1d-4e3f-9a2b-5c6d7e8f9a0b/attachment.mp4"},"createdAt":"2026-07-04T15:40:02.517Z","eventId":"0b6e2f4a-8c1d-4e3f-9a2b-5c6d7e8f9a0b","meta":{"durationSeconds":42.5},"schema":1,"type":"video","tzOffsetMin":-240}
```

## Privacy zones

A privacy zone marks a place, such as home or a hotel, whose coordinates should stay off the record. Create one by long-pressing the map in
Settings → Privacy zones, with "I'm staying here" during a trip, or by accepting the prompt that follows an overnight stay with tracking on.

| Zone | Location events inside it | Notes, photos, videos, audio and AI prompts inside it |
| --- | --- | --- |
| Without a decoy | Discarded before they are saved, leaving a gap in the route | Saved and sent without coordinates |
| With a decoy point (`maskTo`) the server has had for two minutes | Sent as captured; the server moves them to the decoy wherever they are shown | Same |
| With a decoy point the server may not have yet | As without a decoy | As without a decoy |

The two minutes start when the upload of a change made on the phone succeeds, or when a sync brings a change made elsewhere, and they cover
the MCP server's 60-second cache of the zone list. Until two minutes after the first sync that follows an update of the app or a change of
server, and while no server is set, every decoy zone counts as one the server may not have.

- A zone is a circle, or a polygon that takes precedence over the circle. Points on the boundary count as inside.
- The geometry in [PrivacyZone.swift](BasicEventProducer/Core/PrivacyZone.swift) mirrors [zones.ts](../services/shared/src/zones.ts). Change both
  together.
- The editor ([ZoneEditorSheet.swift](BasicEventProducer/Features/PrivacyZones/ZoneEditorSheet.swift)) sets the name, kind, boundary and
  decoy. On its map screen ([ZoneMapEditor.swift](BasicEventProducer/Features/PrivacyZones/ZoneMapEditor.swift)) the map moves under a fixed
  crosshair, and buttons add, move or delete the points of a shape, move the pin, or set the decoy at the crosshair or at a labelled place.
- [ZoneDraft.swift](BasicEventProducer/Core/ZoneDraft.swift) holds the zone being edited and the rules a save must pass:
  - a name;
  - a shape of 3 to 100 points that crosses neither itself nor the 180° meridian, contains the pin, and keeps every edge at least 100 m from it;
  - a boundary that contains no other zone's decoy;
  - a decoy inside the zone, at least 50 m from the pin and outside every other zone.

  A drawn shape is saved as an open ring with `radiusM` reaching its farthest vertex, and every coordinate the editor sets has 6 decimals. A
  ring of more than 100 points, such as a boundary from a public source, is shown and saved back unchanged until the owner replaces it. Such
  boundaries are written through the API; see the [manage-privacy-zones skill](../.claude/skills/manage-privacy-zones/SKILL.md).
- Zone edits take effect on the phone at once and are stored until the server confirms them. The Privacy zones screen shows how many are waiting,
  and "Sync now" tries again.
- A sync fetches the server's list, applies the waiting edits to it, and uploads the result with the version it was based on. If another device
  changed the list in between, the server answers 409 and the sync starts over.
- When two devices change the same zone, each part changed on this phone wins and the other parts come from the server. The parts are the
  name, the kind, the boundary (pin, radius and polygon together) and the decoy. Saving from the editor applies the same rule against the
  phone's current copy, so a change that synced while the editor was open is kept.
- When the server refuses the list (HTTP 400), the screen shows the server's reason. The editor saves no zone that the server's schema would
  refuse.
- A zone leaves the phone when you delete it there, or when the server deletes a zone this phone had already synced. Zones the server has never had
  are uploaded, which also covers a change of server or an emptied list.

## Apple Watch workouts

Settings → Apple Watch workouts has two switches, both off until you turn them on. The first adds each workout an Apple Watch records during a
trip to that trip as a `workout` event. The second adds the workout's GPS route to the trip as location fixes. Turning a switch on shows the
Health permission sheet. [WorkoutImporter.swift](BasicEventProducer/Features/Workouts/WorkoutImporter.swift) imports when the app comes to the
foreground, on "Import now", and when Health reports a new workout, which can wake the app in the background once the phone is unlocked. Health
hears back once the new workouts are stored, and their upload goes on under background time of its own, because HealthKit stops waking an app
that fails to answer three times.

| Step | Rule | Type |
| --- | --- | --- |
| Read | Workouts Health gained since the last read that started after the import's start: the active trip's start when the switch went on, or that moment outside a trip. Turned back on during the trip it was turned off in, by you or because Health could not be read, the import keeps its start | `HealthKitWorkoutSource` |
| Keep | Saved by an Apple Watch, started inside a trip, with no part of it recorded between the switch going off in that trip and coming back on, and not on the phone yet. Other workouts are not stored | `WorkoutImportPlan` |
| Event | Id derived from the workout's HealthKit UUID, created at its start, text such as "Ride · 55 min · 18.4 km", `meta` with `activityType`, `durationMin`, `distanceM`, `endedAt`, `indoor` and `source`. No coordinates and no device block | `WorkoutIdentity`, `WorkoutEnvelope` |
| Route | Read for an outdoor workout added while routes are on, or by the import that turns the workout switch on. Read once, when the watch has saved it: each import looks for it until 24 hours after the workout was added, and the first import after that looks once more and gives it up. A route whose read fails waits like one not saved yet. An import that finds Health locked or out of reach stops reading routes and gives none up | `WorkoutRouteBacklog` |
| Route points | Kept inside the workout's trip, outside its pauses, where the privacy zones would keep a fix the phone took, more than 60 s from the phone's own fixes, removed ones included, and at least 50 m apart, up to 300 per route | `WorkoutRoutePlan` |

- Route points follow the phone's zone rule as it stands at the import: a zone with a decoy drops them until the server has had it for two
  minutes.
- The pause rule reads the trip's record and its `trip_pause` and `trip_resume` markers on the phone, which hold the pauses that ended before
  trip records kept them (`TripRecord.endedPauses`). Before such markers leave the phone, through "Clear sent", "Remove from phone" or "Delete
  everywhere", `EventStore` adds the ended pauses they mark to the trip's record. A pause marker without a resume marker is the pause in
  progress, which the record holds already. A build without the workout import kept no record of the pauses whose markers it removed, so a
  route can fill those pauses.
- The routes switch shows once the workout switch is on, so the workouts added when the workout switch goes on wait for their routes as if
  routes were on. Turning either switch off cancels the routes not yet read.
- A route's fixes share one stream session, so the Outbox shows them as one session, and they go out 20 to a request.
- A workout can be edited and deleted like a note. Deleting it before its route is read also drops the route.
- Without access to Health, as in a build without the HealthKit entitlement, the switches turn themselves off and Settings shows the reason.
  The import notes when it went off, as it does when you turn it off, so turned back on during the same trip it leaves out the workouts
  recorded meanwhile. A refusal on the permission sheet looks like no workouts, and the status line says "No workouts found". Settings →
  Privacy & Security → Health → Event Producer changes the answer. On a device without Health data the workout switch is disabled, with the
  reason beneath it.
- The overlap rule also counts the phone's fixes that have left it: deleted everywhere, deleted before they were sent, or removed from the
  phone only. `EventStore` keeps the stretches such fixes cover, split wherever two of them are more than 2 minutes apart, so a route stays
  off a stretch the owner deleted and still fills a gap inside it, such as an hour in which the phone lay still and took no fix. A build
  without the workout import kept no such record, so a route can fill the stretches its removed fixes left.

## Settings and local data

| Setting | Default | Notes |
| --- | --- | --- |
| Produce, consume and blog URLs | blank | Production values are in [GETTING_STARTED.md](../docs/GETTING_STARTED.md) §7 |
| Bearer token | blank | Create one with `just mint-token`. Stored in `UserDefaults`, outside the Keychain |
| Auto-send, attach device context | on | Device context is battery, thermal state, model and OS version |
| Media quality | Optimized | See [Photo and video quality](#photo-and-video-quality). Stored as `settings.photoUploadOriginal`, the name it had when it covered photos only |
| Wi-Fi only for large attachments | off | Attachments over 2 MB wait for a network that is not cellular |
| Publish while live | on | Read when a trip starts, so a change applies to the next trip. Off, the trip's `trip_start` carries `meta.publishWhileLive: false`, and the server keeps the trip's page, its homepage entry and its place in the trip list off the site until the trip ends |
| Tracking profile | Stroll | Minimum spacing between fixes: Stroll 12 m, Transit 100 m, Precision 5 m |
| Import Apple Watch workouts, Include routes | off | Turning one on asks for Health access |

During a trip started with Publish while live off, the Blog tab opens the home page and its badge reads HELD. The app does not learn of a
release through `POST /v1/trips/{tripId}/publish`, so the tab stays on the home page until the trip ends.

Events live in SwiftData. Attachments are files in `Application Support/Blobs`, and the latest 500 bot replies are in
`Application Support/inbox.json`. Settings, trips, zones, the workout import's start, the times it was off, its anchor and routes still to
come, and the stretches of the phone's track whose fixes were removed are in `UserDefaults`.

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

The HealthKit entitlement needs a provisioning profile for the app's own App ID. The first signed build registers `dev.mbw.BasicEventProducer`
with HealthKit for the team and creates that profile, which needs the Mac online and Xcode signed in to the Apple ID under Settings →
Accounts. Later builds reuse the profile. Without `CODE_SIGN_ENTITLEMENTS` the app builds with the team's wildcard profile, and the workout
switches turn themselves off.

To work in Xcode, open `app/BasicEventProducer.xcodeproj`, select the phone and press Cmd-R. New files under `BasicEventProducer/` join the target
automatically.

## Testing

The unit tests run on a simulator and need no backend. The camera, Bluetooth and Health reads need a real iPhone; no test touches
`HKHealthStore`.

```bash
xcodebuild test -project app/BasicEventProducer.xcodeproj -scheme BasicEventProducer \
  -destination 'platform=iOS Simulator,id=<simulator-id>' CODE_SIGNING_ALLOWED=NO
```

`xcrun simctl list devices available` prints simulator ids. An id names one simulator, while a name such as "iPhone 17 Pro" can match several
runtimes or none.

| Area | Files in `BasicEventProducerTests/` |
| --- | --- |
| Wire format and batching | `EnvelopeBuilderTests`, `BatchPolicyTests` |
| Sending and resending | `EventProducerTests`, `ResendPolicyTests`, `BackgroundTimeTests` |
| Files over 4 MiB: upload links, progress, cancelling | `LargeAttachmentTests` |
| Edits, deletions | `EventRevisionTests`, `OutboxDeleteConfirmationTests` |
| Privacy zones | `ZoneFilterTests`, `ZoneSyncTests`, `PolygonZoneTests`, `ZoneGeometryTests`, `PrivacyZoneStoreTests`, `PrivacyZoneEditorTests`, `PrivacyZoneMapOverlayTests` |
| Location | `LocationServiceTests`, `CaptureLocationPolicyTests` |
| Library photos and videos | `MediaOriginTests`, `LibraryCapturePlanTests` |
| Video preparation and length, voice-note length | `VideoOptimizerTests` (re-encodes a clip it writes with an iPhone's metadata), `VideoLengthTests`, `AudioRecorderTests` |
| Trips, tabs, live mode | `TripManagerTests`, `TripPauseTests`, `TripLifecycleTests`, `PublishWhileLiveTests`, `OutboxSectioningTests`, `EventDetailTests`, `InboxReadStateTests`, `BlogURLTests`, `BlogWebViewTests`, `LiveModeTests` |
| Apple Watch workouts | `WorkoutIdentityTests`, `WorkoutActivityTests`, `WorkoutEnvelopeTests`, `WorkoutImportPlanTests`, `WorkoutRoutePlanTests`, `WorkoutRouteBacklogTests`, `WorkoutImporterTests`, `HealthKitWorkoutSampleTests`, `EventStoreImportTests` |
| AI prompts | `ModelChoiceTests`, `ReasoningEffortTests`, `AppSettingsLLMTests` |

### Without AWS

To watch uploads arrive, run the mock server on a Mac on the same Wi-Fi:

```bash
python3 tools/mock_server.py   # listens on :8080, prints each event, saves attachments to ./received_blobs/
ipconfig getifaddr en0         # the Mac's address
```

Set the produce URL to `http://<address>:8080/produce`. The app derives `/uploads` from it, and the mock hands out links that point back at
itself, stores PUT files under `./received_blobs/uploads/`, and answers 409 `upload_missing` to an event that names a file it never received
([tools/README.md](../tools/README.md#mock-server)). The mock handles uploads only: privacy-zone syncs fail against it, and the phone keeps its
zones.

## Adding a new capture type

1. Add a case with a label and icon to `EventType` in [EventKind.swift](BasicEventProducer/Models/EventKind.swift), and its wire name to
   [EnvelopeBuilder.swift](BasicEventProducer/Core/EnvelopeBuilder.swift). Extend `EnvelopeBuilderTests`.
2. Write a view in `Features/` that calls `store.create(...)` and then `producer.submit(...)`.
   [NoteComposerView.swift](BasicEventProducer/Features/Notes/NoteComposerView.swift) is a short example.
3. Add a row between the `capture-rows` markers in [CaptureHomeView.swift](BasicEventProducer/App/CaptureHomeView.swift).
4. Add the permission text the hardware needs to `Info.plist`.

The server rejects unknown types, so deploy the server side first. The [add-an-event-type skill](../.claude/skills/add-an-event-type/SKILL.md) covers
both sides.

## Limits

| Limit | Effect |
| --- | --- |
| 50 MB per photo, 250 MB per video or voice note | `/v1/uploads` answers 413, and the event stays in the Outbox as refused. Optimized media stays well below: a minute of 720p video is up to about 56 MB. |
| 4 MiB inside the produce request | A larger file takes three requests: the link, the upload to S3, then the event. |
| One minute per video | The camera stops at 60 s, and a longer library clip is refused when it is picked. |
| 30 minutes per voice note | The recorder stops by itself; a full-length note is about 14 MB. |
| One library item at a time | Use the [import-old-photos skill](../.claude/skills/import-old-photos/SKILL.md) to add a folder of photos as a past trip. |
| On-device AI needs Apple Intelligence | It runs on an iPhone 15 Pro or later. Other phones, including the iPhone 12 Pro, show the reason it is unavailable. The Apple cloud option needs iOS 27 and a build from Xcode 27. |
| Free Apple ID signing | The app stops launching 7 days after it was installed. A paid developer account extends this to a year. |
| Bluetooth Low Energy only | iOS gives apps no access to classic Bluetooth serial or wired UART. Bridge such a device to BLE. |
