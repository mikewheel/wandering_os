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

- `EventStore` marks the trips whose deletion still waits for the server, marks uploads that were cut off when the app last stopped as
  failed, and clears edits and deletions that were delivered.
- `AttachmentUploader` reconnects to its background session, so file uploads that ended while the app was not running report to
  `EventProducer`.
- `PrivacyZoneStore` syncs the zone list with the server.
- `ConnectivityMonitor` starts watching the network.
- `InboxService` starts its polling timer.

[App/AppDelegate.swift](BasicEventProducer/App/AppDelegate.swift) runs at every launch, also when iOS launches the app in the background and no
view appears. Its `LaunchWork` first has `WorkoutImporter` watch Health for new workouts, when the workout import is on, and then starts
location tracking again when the app stopped during a trip with tracking on ([Tracking after a relaunch](#tracking-after-a-relaunch)). The
delegate also receives iOS's wake-up when the uploads of a closed app finish, and passes it to `AttachmentUploader`.

[App/RootView.swift](BasicEventProducer/App/RootView.swift) then shows five tabs. Each time the app comes to the foreground, it
resends what is due, syncs privacy zones, polls for replies, imports new workouts and asks the server about the
active trip.

| Tab | View | Purpose |
| --- | --- | --- |
| Capture | `CaptureHomeView` | Start, pause, resume or end a trip, and open a capture screen. Captures made during a trip carry its id. |
| Outbox | `OutboxView` | Every event with its delivery status, grouped by trip, with "Send all". Edit or delete an event from its detail screen, and delete a trip that has ended from the menu of its section. A deleted trip lists its events in one collapsed section. |
| Inbox | `InboxView` | Replies from the trip bot |
| Blog | `BlogView` | The published trip page in a web view, with videos playing inside the page |
| Settings | `SettingsView` | Endpoints, token, upload and tracking options, live mode, privacy zones, Apple Watch workouts |

## Source map

| Folder in `BasicEventProducer/` | Contents |
| --- | --- |
| `App/` | App entry point, app delegate, tab bar, capture menu |
| `Models/` | `Event` (the one SwiftData model), `EventType` and `EventStatus`, which types can be edited, moved or deleted, what one edit changes (`EventChanges`), `JSONValue` for free-form metadata |
| `Core/` | Storage (`EventStore`, `BlobStore`), upload (`EventProducer`, `BackgroundUploader`, `AttachmentUploader`, `BackgroundTime`, `EnvelopeBuilder`, `BatchPolicy`, `ResendPolicy`, `RetryPolicy`, `ConnectivityMonitor`), settings, trips, deleting a trip (`TripDeletion`), live mode, privacy-zone geometry, the fields of the edit sheet (`EventDraft`), the new time and place of an edit (`EventTimeEdit`, `PlaceEdit`), what the server has for an edited event (`ServerValues`) |
| `Features/Notes`, `Media`, `Audio`, `Bluetooth`, `Sensors`, `LLM` | One capture screen each, with the service that reads the hardware or model. `Media` also prepares videos (`VideoOptimizer`, `VideoLength`) |
| `Features/Location` | Single fixes, continuous tracking (`LocationStreamEngine`), tracking profiles, the "Include Location" option on other captures |
| `Features/Trips` | Start, pause, resume and end (`TripLifecycle`), "I'm staying here", the server's answer on a trip's name and on whether it was released or deleted (`TripStateService`, `TripStateClient`), and the trip that was under way when a capture screen opened (`OpenedTrip`) |
| `Features/PrivacyZones` | Zone map, zone editor, server sync (`PrivacyZoneStore`, and the merge in `ZoneSync`) |
| `Features/Workouts` | Apple Watch workout import: the HealthKit reads, the importer, the rules for trips and route points, the Settings section |
| `Features/Outbox`, `Inbox`, `Blog`, `Settings` | The remaining tabs. `Outbox` holds what its list shows and when it is read (`OutboxListing`, `OutboxFeed`), the event's screen, the edit sheet and the server's answer on what became of an event (`EventStateService`, `EventStateClient`) |

[Info.plist](Info.plist) holds the permission prompts and the three background modes: `location` for tracking, `bluetooth-central` for Bluetooth
captures and `audio` for voice memos. [BasicEventProducer.entitlements](BasicEventProducer.entitlements) grants HealthKit and its background
delivery.

## From capture to upload

1. A capture screen calls `store.create(...)`. [EventStore](BasicEventProducer/Core/EventStore.swift) writes any attachment to disk, adds the trip
   id, timezone offset and device context, and saves an `Event` with status `pending`. Videos are prepared before this step (see
   [Photo and video quality](#photo-and-video-quality)). When the phone has no room for the attachment, nothing is saved: the screen stays
   open and says so, and Send works once there is space.
2. The screen calls `producer.submit(event)` and closes. With auto-send on, [EventProducer](BasicEventProducer/Core/EventProducer.swift) posts the
   event in a task of its own and asks iOS for background time to finish it ([BackgroundTime.swift](BasicEventProducer/Core/BackgroundTime.swift)).
   The size of the attachment file on disk decides how it travels:
   - Up to 4 MiB, inside the produce request, through a background `URLSession` (`BackgroundUploader`). An attachment sent offline shows as
     "Sending…" in the Outbox until the network returns or you tap "Cancel upload".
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
- The answer decides what happens next, to the event and to the automatic pass that sent it:

  | Answer | Automatic resend | The pass |
  | --- | --- | --- |
  | 400, 413, 415, 422, from produce or from `/v1/uploads` | No. The event is at fault, and its detail screen says the server refused it. | Goes on |
  | 409 `upload_missing` from produce: the uploaded file is gone | Yes, after the delay; the file is uploaded again first | Stops |
  | 5xx from produce or from `/v1/uploads` | Yes, after the delay | Goes on, and stops at the second one in a row |
  | Any other error from these two, such as 401 for a refused token, or no answer | Yes, after the delay | Stops |
  | An error from S3 on the file upload, most often 403 for an expired link | Yes, after the delay, with a new link | Goes on, since it does not wait for the upload |

- A pass stops where the rest would most likely fail too. The 409 is the exception, since only that event's file is missing. The whole queue
  then waits before the next pass, longer each time until an event is sent. So a request that the server fails each time holds back no other,
  and the app makes few requests while the network fails or the server is down. The failed deletion of a trip never stops a pass.
- "Send all" sends every `pending` and `failed` event at once, including those waiting out a delay and those the server refused. It leaves
  out the events of a deleted trip and a trip's deletion that the server refused. The Send button on an event's detail screen sends that one.
- A file upload continues while the app is suspended, and after iOS ends the app; iOS wakes the app when it finishes, and the event goes out.
  At launch the app marks every event that was sending as failed, and an event whose upload is still running shows as sending again at the
  upload's next progress report. Force-quitting the app cancels the upload, and the next launch starts it again from the first byte. A failed
  produce request after a successful upload is retried without uploading the file again.
- "Cancel upload" on the detail screen stops the upload of a file of any size, also one that waits for the network, and marks the event
  failed. The event waits for Send or "Send all", which upload the file from the start under the same event id. An event that reads
  "Interrupted — will retry" after a relaunch has the button too, because iOS may still hold its request. A file of up to 4 MiB travels in
  the same request as its event, so the server may have received both before the cancel; "Delete everywhere" removes the event there.
  Deleting an event also cancels the upload of its file.
- Within a pass, the deletion of a trip goes first, then edits and deletions, then the location fixes the phone took, then the other
  captures. Among these, events whose file goes through an upload link come last, so a long upload does not hold back notes and photos. The
  routes of [Apple Watch workouts](#apple-watch-workouts) go at the very end, because one route can take 15 requests. An edit or a deletion
  made while a pass runs goes out ahead of what is left of it.
- After a 5xx for an edit or a deletion, the captures go next, or one request of a route when no capture waits. The other edits and deletions
  follow, ahead of the routes. Deleting a tracking session queues a deletion for each of its fixes, and a server that fails all of them still
  gets the captures and the routes.
- Location tracking uploads fixes in batches: at 20 fixes, after 60 s, when another event is captured, and when tracking stops
  ([BatchPolicy.swift](BasicEventProducer/Core/BatchPolicy.swift)). Edits and deletions go out in batches of their own.
- A batch succeeds or fails as a whole, and the events of a refused batch are then sent one at a time. An edit or a deletion that has failed
  three times goes alone, so that one the server fails each time does not hold back the rest of its batch.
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
| No upload tried yet | Changes the copy on the phone, which goes out with the new values | Removes the only copy |
| Sent, or tried and unconfirmed | Sends one `event_edit` with the fields that changed | "Delete everywhere" sends `event_delete`; "Remove from this phone" leaves the published page alone |

- Text can be edited on notes, locations, photos, videos, voice memos, workouts, trip names and trip summaries.
- Every type can be deleted except a trip's start and end.
- Notes, locations, photos, videos, voice memos and workouts can be moved to another time and place, and all of them except locations can
  lose their place.
- Edits and deletions change the published page and the AI tools. The S3 archive keeps the original.
- Unsent ones are listed under "Edits and deletions" at the top of the Outbox, except those of a deleted trip, which sit with its events.
  Discarding one there cancels it.
- Deleting a tracking session sends one `event_delete` per fix, in batches of 20.

[EventRevisions.swift](BasicEventProducer/Models/EventRevisions.swift) holds these rules and mirrors
[revisions.ts](../services/shared/src/revisions.ts), as the website's owner mode does in
[ownerRules.ts](../web/src/lib/ownerRules.ts). Change all three together.

The edit sheet ([EditEventSheet.swift](BasicEventProducer/Features/Outbox/EditEventSheet.swift)) has a section for each field the type allows.

| Section | Control | Field of the `event_edit` |
| --- | --- | --- |
| Text | A text field for a trip's name, which cannot be empty, and a text editor for the other types | `text` |
| Time | A date and time picker in the time zone the event was captured in (`tzOffsetMin`). It offers times from a second after the trip's start to a second before its end (`EventTimeEdit.allowedRange`), or to now for the active trip and for an event outside a trip. It sets the minute, and the event keeps its seconds | `meta.newCreatedAt` |
| Place | The coordinates, "Choose on map", and "Remove place" for the types that can lose their place | `meta.place`: `{lat, lon}` to 6 decimals, or `null` |

- An edit carries only the fields that changed. One that changes only the time or the place has no `text`, which the server reads as
  unchanged.
- The event can change while the sheet is open, when the server's answer about it arrives or the server refuses an edit that was on its way.
  An untouched field then takes the event's new value, a touched one keeps what you entered, and Save sends only the fields you changed
  ([EventDraft.swift](BasicEventProducer/Core/EventDraft.swift)).
- A new place replaces `latitude` and `longitude` in the event's `meta`, and removes the accuracy, altitude, speed, course and time of the fix
  the event was captured with.
- The map picker ([PlacePickerView.swift](BasicEventProducer/Features/Outbox/PlacePickerView.swift)) moves the map under a fixed pin. It
  starts at the event's place, else at the place of the event of the same trip nearest in time, else at the phone's last fix. "Use current
  location" moves it to the phone's position.
- The picker and `EventStore.revise` follow the capture rule for privacy zones (`CaptureLocationPolicy.mayAttach`). A spot inside a zone
  without a decoy, or with a decoy the server may not have yet, cannot be used. A spot inside a zone with a decoy can, and the published page
  shows the decoy.
- Without a place of its own, an event in a trip appears on the trip page at the position recorded nearest to its time, if one is within 15
  minutes. An event outside a trip appears without a place.
- The server checks the same rules and refuses a time more than 5 minutes ahead of its clock.

### An edited event on the phone

An event on the phone shows the text, time and place the server has, with the phone's own edits on top that are still on their way. While
an edit is unsent the event stores the server's values beside its own, and
[ServerValues.swift](BasicEventProducer/Core/ServerValues.swift) holds the rules.

| The edit | The event on the phone |
| --- | --- |
| Waits, is on its way, or failed in a way that is tried again | Shows the change |
| Accepted | Shows the change, which is the server's value from then on |
| Refused: 400, 413, 415 or 422 | Goes back to the server's values, with the edits that still wait on top. The refused edit stays under "Edits and deletions" with the server's reason as its last error. Send tries it again, and the change comes back when the server accepts it |
| Discarded | Goes back in the same way. The change comes back if it was already on its way, in the edit or in the event itself, and the server takes it |

- Text, time and place each show the newest edit that set them, by the time the edit was made, which is how the server merges them.
- The name of a trip goes back with the text of its `trip_start`.
- The server refuses a batch whole, and the app then sends its events one at a time. An edit counts as refused when the request that carried
  it alone was.
- An event whose upload is unconfirmed goes out again as the phone shows it, with the changes of its unsent edits. A refused edit leaves such
  an event only once the server has confirmed the event. A server without an earlier copy stores the event with those changes, and they stay
  when an edit is refused or discarded.
- After an attempt whose answer was lost, or that the server noted but could not pass on, the phone cannot tell which copy the server has. It
  assumes the earlier one. The event's screen shows the server's text and place the next time it opens.
- An event never sent, and one of a trip the server has deleted, changes on the phone only and stores no second set of values.

### An event edited or deleted on the website

[EventStateService.swift](BasicEventProducer/Features/Outbox/EventStateService.swift) asks `GET …/v1/events/<eventId>` when an event's screen
opens, and again when the server accepts an edit of the event while the screen is open. It asks about sent events whose type can be edited,
moved or deleted, unless their trip is marked deleted. The [workout import](#apple-watch-workouts) asks about a workout before it reads its route.

| Answer | On the phone |
| --- | --- |
| 200 | Its text, time and place become the server's values, with the edits still on their way on top. A value that is the same on the wire stays as the phone has it: a time to the millisecond, a place to 6 decimals |
| 200 with `deleted: true` | The event is marked for good, and its row and its screen say that it was deleted on the website. It takes no more edits and stays as it is when a waiting edit of it is discarded. Delete removes the copy on the phone without sending anything. The reply to a deleted question leaves [the Inbox](#the-inbox) |
| 410 | The event's trip is [marked deleted](#a-trip-marked-deleted), as after a 410 about the trip |
| 404 or 409 | Nothing. The server has not stored the event yet |
| Any other answer, one without the event's time, or no network | Nothing. The event's screen, or the status of the workout import, says that it could not check for changes |

An answer can be from before an edit that the server accepted while the question was on its way. The app drops such an answer and asks again.

### Pausing and ending a trip

[TripLifecycle.swift](BasicEventProducer/Features/Trips/TripLifecycle.swift) pauses, resumes and ends the trip for the Capture tab and the End sheet.

- Pausing sends `trip_pause` and stops location tracking. Resuming sends `trip_resume` and restarts tracking if it was on.
- Ending sends `trip_summary` when a summary was written, then `trip_end`, and stops tracking. The End sheet closes at once.
- A pause or an end waits until the server has answered the fixes that tracking still held and any other fixes the phone took that are
  already on their way. The app asks iOS for background time to finish, because tracking no longer keeps it running.
- The order matters for `trip_end`: the live-publisher rebuilds the page on it and skips rebuilds for the next 45 s, so fixes that arrive in
  that time show only after a later rebuild or the final "Re-publish". Fixes can still arrive after the marker in three cases:
  - fixes whose send failed go out again after their backoff;
  - with auto-send off, the fixes stay `pending` until you send them, while `trip_end` goes out at once;
  - the marker does not wait for the route of a workout.
- Tracking switched on with no trip active runs until you switch it off or the app stops.
- The pause survives a relaunch. Captures made meanwhile still belong to the trip, and tracking stays off until you resume.

The pause, resume and end markers are saved at the tap with the tap's time, and carry the phone's place when one can be had. Every place a
marker carries is accurate to 100 m, so a vaguer fix in hand counts as no fix:

| At the tap | Place on the marker |
| --- | --- |
| The newest fix in hand is at most 60 s old | That fix |
| Tracking is camped, or CoreLocation reports the phone at rest | The newest fix, whatever its age |
| Anything else: tracking off, a resume, an older fix while moving | A new fix, if one arrives within 15 s and is accurate to 100 m |
| The fix is inside a privacy zone that drops coordinates, or privacy zones may be missing on the phone | None |

- Automatic sends leave the marker alone until its place is known and the last fixes are sent, with no screen waiting. A summary waits with
  its `trip_end` and goes out just before it. "Send all" sends them at once, without the place.
- The End sheet requests a fix as it opens when a marker would need one, so the fix is usually in hand by the tap.
- The fix's own time is in the marker's `meta.timestamp`. A held fix can be hours older than the marker, and a requested one up to 15 s newer.
- The marker goes out without a place when location is denied, when no fix arrives within 15 s, when the fix is vaguer than 100 m, and when a
  capture with "Include Location" or "I'm staying here" takes over the request meanwhile (`LocationService` serves one request at a time).
- "I'm staying here" asks again when a marker or the End sheet takes over its request, so the lodging zone still gets its fix. When it gets
  none, an alert says that no zone was created.

### Tracking after a relaunch

`LocationStreamEngine` stores whether tracking is on. When the app stopped with tracking on, the next launch decides:

| At the launch | Tracking |
| --- | --- |
| A trip is under way | Goes on, also if it was switched on before the trip started |
| The trip is paused | Off. Resuming the trip starts it again |
| No trip is under way | Off |
| The app may no longer use the location | Off, and the Location screen says why |
| [Privacy zones may be missing on the phone](#zones-the-phone-cannot-read) | Off, and the Location screen says why |

After a launch that left it off, tracking stays off until you switch it on, whatever changes in the meantime. Resuming a trip that was
paused at the launch starts it too, unless privacy zones may be missing at that moment.

| What stopped the app | What launches it |
| --- | --- |
| A swipe in the app switcher, or a restart of the phone | You, by opening it. Nothing is recorded until then |
| iOS, for example for memory, or a crash | iOS, in the background, for the next position |

- iOS also launches the app in the background for a new workout, while the [workout import](#apple-watch-workouts) is on, and when an upload
  ends. Tracking then follows the same rules. After a crash, or when iOS ended the app, positions arrive at once, because iOS kept the
  tracking session. After a restart of the phone there is none, so the first position arrives when you open the app, and tracking then goes on
  off screen.
- Every launch begins a new tracking session with its own `streamSessionId`. The trip's page joins the last position before the gap and the
  first one after it with a straight line.
- A session begins with a position at most 60 s old. CoreLocation can first hand over the last one it knew, from before the app was closed.
- When iOS has no answer on the location permission, for example because "Allow Once" has run out, the launch asks for it.
- While privacy zones may be missing on the phone, the switch and "Resume" leave tracking off too.
- A launch that starts tracking also asks the server about the trip, and the app asks again when the network returns. Once the server answers
  that the trip was deleted on the website, tracking stops and the phone sends nothing more of it.

### Deleting a trip

"Delete trip…", in the menu of a trip's section in the Outbox, removes a trip that has ended: its page, its homepage entry and its answers in
MCP, and then its events on the phone. The S3 archive keeps what the server received. The server has no undo;
[UNPUBLISH_PLAN.md](../docs/UNPUBLISH_PLAN.md#deleting-and-erasing-a-trip) has the restore by hand.

| Trip | Its menu |
| --- | --- |
| Ended | "Delete trip…" |
| Under way | "To delete this trip, end it first." |
| Marked deleted, or known to this phone only by the id its events carry | No entry |

The question ([TripDeleteConfirmation.swift](BasicEventProducer/Features/Outbox/TripDeleteConfirmation.swift)) names the trip and counts its
events on the phone, those never sent, and those the server has not confirmed. "Delete trip" then:

1. queues one `trip_delete` event with the trip's id and no text, metadata or device context. It is listed under "Edits and deletions" with
   the trip's name. It goes out at once, beside a pass that is already running, and a retry goes ahead of everything else that waits, also
   during a pass, under the rules in [Sending and retrying](#sending-and-retrying). With auto-send off it waits for "Send all" or its Send button;
2. marks the trip deleted and stops the uploads of its files ([A trip marked deleted](#a-trip-marked-deleted)). The trip's events stay in the
   Outbox until the server has the deletion.

| The `trip_delete` | The trip on the phone | Discarding it |
| --- | --- | --- |
| Not sent yet, or the server cannot have it: it answered another 4xx, or could not be found or connected to | Marked deleted | Brings the trip back |
| On its way, or an attempt ended in any other way, such as a timeout or a 5xx answer | Marked deleted | Not possible: the server may have it, and a deleted trip cannot come back. It stays in the Outbox until the server answers |
| Accepted, a repeat included | Its events are removed with their files and their queued edits and deletions, and the replies to its questions leave [the Inbox](#the-inbox). The mark and the trip's name stay | |
| Refused: 400, 413, 415 or 422 | As it was, and its unsent events are sent again. The row shows the reason | Removes the row. A refused deletion is not sent again, and "Delete trip…" asks again |

- Without a network no attempt is made. The error of a failed attempt leaves open whether the request had left the phone, and the deletion
  could then no longer be discarded.
- One save removes the trip's events and marks the `trip_delete` sent. If the app stops before that save, the deletion goes out again under
  the same id after a relaunch, and the server answers it as a repeat.
- An event saved into the trip after the question was answered, such as a library photo from the trip's dates, stays on the phone when the
  others leave, because the question did not count it. "Clear sent" removes it.

[TripDeletion.swift](BasicEventProducer/Core/TripDeletion.swift) holds these rules.

### A trip released, renamed or deleted on the website

[TripStateService.swift](BasicEventProducer/Features/Trips/TripStateService.swift) learns from `GET …/v1/trips/<tripId>` whether the
owner released, renamed or deleted a trip on the website.

| Trip | Asked |
| --- | --- |
| The active trip | When the app comes to the foreground, when a launch starts tracking again, when the network returns during tracking, when the Blog tab opens, and on the Blog tab's pull to refresh |
| Each other trip that an event in the Outbox or a reply in the Inbox names | When that tab opens, until the tab has had one answer about the trip since launch |

| Answer | On the phone |
| --- | --- |
| 200 with `holdReleasedAt` | A held active trip is released: the Blog tab opens the trip's own page, and the badge reads LIVE |
| 200 without `holdReleasedAt` | A held trip stays held. One that the owner also hid reads `withheld: "hidden"` |
| 200 with another `name` | The trip takes the name, and so does its `trip_start`. A rename made on this phone stays on top while it waits. A name read before the server accepted such a rename is dropped, and the next question brings the current one |
| 410 | The trip is [marked deleted](#a-trip-marked-deleted). An active trip ends and tracking stops, as with End, but neither `trip_end` nor `trip_summary` is sent. An alert says once that the trip was deleted on another device, and shows at the next launch if the app closed before it could |
| 404, any other answer, or no network | Nothing |

### A trip marked deleted

A trip is marked deleted when the server reports it deleted, or when its deletion is confirmed on this phone.

- The mark outlives a relaunch. Trips the server has deleted are stored with the other trips in `UserDefaults` (`trips.deleted`). A deletion
  still waiting for the server marks its trip through the queued `trip_delete`, which `EventStore` reads at launch.
- The producer sends none of the trip's unsent events, its last fixes included, and stops the uploads of its files, those that iOS holds
  until the network returns included. What went out before the phone learned of the deletion is archived by the server and ignored everywhere
  else.
- The Outbox lists the trip's events, with its unsent edits and deletions, in one collapsed "Trip deleted · N" section whose rows read
  "Trip deleted", and the event screen's Send button is off.
- The replies to the trip's questions leave [the Inbox](#the-inbox) once the server has deleted the trip.
- A library photo or video from the trip's dates joins the trip and stays on the phone with its other events. The capture screen names the
  trip as deleted, or as being deleted while its deletion waits.
- A capture stays with the trip that was under way when its screen opened, if that trip is marked deleted by the time the capture is saved
  and no other trip is under way. With no trip it would be sent, and show among the stray captures on the homepage. Capture screens read the
  trip with [`@OpenedTrip`](BasicEventProducer/Features/Trips/OpenedTrip.swift).

While its deletion waits, the trip can still come back, with what changed on the phone meanwhile. The edit sheet, the event's screen, the
capture screen of a library item and the question before an event is removed say so.

| On the phone | While the deletion waits | Once the server has deleted the trip |
| --- | --- | --- |
| Editing one of its events | Queues the edit with the trip. It goes out if the trip comes back | Changes the phone only |
| Deleting one of its events | "Delete everywhere" queues the `event_delete` with the trip. "Remove from this phone" leaves the event on the published page if the trip comes back | Removes the copy on the phone, the only one left |
| "Clear sent" in the section's menu | Absent, because the events leave by themselves once the server has the deletion | Removes all of them after a confirmation |

### Photos and videos from the library

A library item is saved with the date, timezone offset and GPS position stored in its file. The capture screen shows the date, place and trip before
you send.

| Missing or withheld | Result |
| --- | --- |
| Date | The current time |
| Timezone offset | The phone's timezone on that date |
| GPS position | No location |
| Position inside a privacy zone without a decoy the server has had for two minutes, or "Include Location" off | No location, and the position is removed from the uploaded file |

The trip is the one that was under way on that date, or none. An item without a date gets the trip of a capture made now. Captures made with
the camera use the current time, place and trip.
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
- Voice notes stop at 30 minutes, about 14 MB at 62 kbit/s, and the recorder shows the limit beside its clock. A recording goes on while the phone
  is locked. A phone call, an alarm or another app that takes the microphone ends it, and what was recorded until then can be sent. The back
  button and the tabs are hidden until Stop.

### A voice memo that was not sent

A memo that was neither sent nor discarded stays on the phone when the Audio screen closes or iOS ends the app
([UnsentMemos.swift](BasicEventProducer/Features/Audio/UnsentMemos.swift)). The Capture tab then says "A memo has not been sent", and the Audio
screen offers the memo again. The phone keeps one: Record asks before it replaces a memo.

Sent from the screen it was recorded on, a memo gets the time and place of Send, like every capture. Sent on a later visit, it is saved like a
[library item](#photos-and-videos-from-the-library), and the screen shows its date, place and trip:

| | Value |
| --- | --- |
| Date and timezone offset | Those of the start of the recording |
| Place | The phone's position as the recording started, from a fix at most a minute old. None inside a privacy zone without a decoy the server has had for two minutes, or when "Include Location" was off as the last visit ended |
| Trip | The one that was under way then |

- The caption and the transcript are not kept.
- Swiping the app closed during a recording ends it, and the memo is kept. After a crash during a recording its file cannot be played. The app
  removes it, and the Audio screen says "The last recording could not be saved."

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
| `GET …/v1/events/<eventId>` | When the screen of a sent event opens, when the server accepts an edit of the event while it is open, and before the route of an Apple Watch workout is read | Learn whether the owner edited or deleted the event on the website |
| `GET …/v1/trips/<tripId>` | On foreground, when a launch starts tracking again, when the network returns during tracking, when the Blog tab opens or refreshes, and when the Outbox or the Inbox opens, for each other trip it has no answer about yet | Learn whether the owner released, renamed or deleted the trip on the website |
| `GET`, `POST …/v1/live` | When Settings opens, and when the switch changes | Read, start or stop the [Flink job](../flink/README.md) |
| `GET <blog URL>/?trip=trips/<tripId>` | Blog tab | Show the active trip, or the site home page when no trip is active or the server holds the trip's page |

The privacy-zones, uploads, events, trips and live URLs replace the last path segment of the produce URL; Settings has an override for the live one. Requests send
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

## The Inbox

[InboxService.swift](BasicEventProducer/Features/Inbox/InboxService.swift) fetches the replies of `@bot` from the consume URL, at the times
listed under [HTTP calls](#http-calls). New replies count in the tab's badge, and leaving the tab moves them to "Earlier". A reply comes with
the trip of its question.

| What happens | The reply |
| --- | --- |
| The server accepts the deletion of its trip, or reports the trip deleted on another device | Leaves |
| The server accepts the `event_delete` that this phone sent for its question | Leaves |
| The deletion of the trip or the question waits in the Outbox, or the server refuses it | Stays |
| The app learns that its question was [deleted on the website](#an-event-edited-or-deleted-on-the-website), as the question's screen opens | Leaves |
| The question is removed from this phone only | Stays |
| It arrives after the app has learned that its trip or its question is deleted | Is left out |
| You swipe it and tap Delete | Leaves this phone. The archive keeps it |

- The server hands out no reply about a deleted trip or question. One can be on its way while the deletion is accepted, so the app also
  remembers the last 500 events it knows to be deleted, in `UserDefaults`. Each fix of a deleted tracking session counts as one.
- A reply stored before the app kept the trip takes it at launch from the question, if that is still on the phone. One whose question has
  left the phone stays until you delete it.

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

### Zones the phone cannot read

The phone may be unable to read a zone it stored, for example because an older version of the app was installed. Until it has all of its zones
again, it saves no position:

- Location tracking stays off, and "Capture location now" is disabled.
- Other captures and trip markers are saved and sent without a place. A library photo or video also loses the position in its file.
- An edit cannot give an event a new place.
- The route of an [Apple Watch workout](#apple-watch-workouts) is not read. The workout itself is imported and sent as usual.

The Privacy zones screen says what is missing:

| Missing | What brings it back |
| --- | --- |
| Zones that were in sync with the server | The next sync, if the app can read every zone on the server |
| A zone or a change that the server had not confirmed | You. Add or change the zone again, then tap "The list is complete" |
| Any zone, when the server's list does not go on from the phone's last sync: another server, or one that lost its list | You, in the same way |

- The zones that the phone can still read stay in the list, and their waiting edits are uploaded.
- With no server set, the screen asks you to check the list at once.

## Apple Watch workouts

Settings → Apple Watch workouts has two switches, both off until you turn them on. The first adds each workout an Apple Watch records during a
trip to that trip as a `workout` event. The second adds the workout's GPS route to the trip as location fixes. Turning a switch on shows the
Health permission sheet. [WorkoutImporter.swift](BasicEventProducer/Features/Workouts/WorkoutImporter.swift) imports when the app comes to the
foreground, on "Import now", and when Health reports a new workout, which can wake the app in the background once the phone is unlocked. Health
hears back once the new workouts are stored, before the server is asked anything and also while an earlier import still reads routes. The routes
and the upload go on under background time of their own, because HealthKit stops waking an app that fails to answer three times.

| Step | Rule | Type |
| --- | --- | --- |
| Read | Workouts Health gained since the last read that started after the import's start: the active trip's start when the switch went on, or that moment outside a trip. Turned back on during the trip it was turned off in, by you or because Health could not be read, the import keeps its start | `HealthKitWorkoutSource` |
| Keep | Saved by an Apple Watch, started inside a trip that is not marked deleted, with no part of it recorded between the switch going off in that trip and coming back on, and not on the phone yet. Other workouts are not stored | `WorkoutImportPlan` |
| Event | Id derived from the workout's HealthKit UUID, created at its start, text such as "Ride · 55 min · 18.4 km", `meta` with `activityType`, `durationMin`, `distanceM`, `endedAt`, `indoor` and `source`. No coordinates and no device block | `WorkoutIdentity`, `WorkoutEnvelope` |
| Route | Read for an outdoor workout added while routes are on, or by the import that turns the workout switch on. Read once, when the watch has saved it: each import looks for it, and the first look more than 24 hours after the workout was added is the last. A route whose read fails waits like one not saved yet. An import that finds Health locked or out of reach stops reading routes, and those it did not read keep waiting | `WorkoutRouteBacklog` |
| Route points | Kept inside the workout's trip, outside its pauses, where the privacy zones would keep a fix the phone took, more than 60 s from the phone's own fixes, removed ones included, and at least 50 m apart, up to 300 per route | `WorkoutRoutePlan` |

- Route points follow the phone's zone rule as it stands at the import: a zone with a decoy drops them until the server has had it for two
  minutes. While [privacy zones may be missing on the phone](#zones-the-phone-cannot-read), no route is read and none is given up, however
  long that takes, and the status line says so. The first import after the zones are back reads them.
- Before an import reads routes, it asks the server whether the owner deleted their workouts on the website
  ([EventStateService](#an-event-edited-or-deleted-on-the-website)), once about each and four at a time. After four questions without an answer
  it asks no more. A workout deleted there, by itself or with its trip, drops its route. Without an answer the route waits, however long, and
  Settings says so. A workout that was never sent needs no question.
- The pause rule reads the trip's record and its `trip_pause` and `trip_resume` markers on the phone, which hold the pauses that ended before
  trip records kept them (`TripRecord.endedPauses`). Before such markers leave the phone, `EventStore` adds the ended pauses they mark to the
  trip's record. A pause marker without a resume marker is the pause in progress, which the record holds already. A build without the workout
  import kept no record of the pauses whose markers it removed, so a route can fill those pauses.
- The routes switch shows once the workout switch is on, so the workouts added when the workout switch goes on wait for their routes as if
  routes were on. Turning either switch off cancels the routes not yet read.
- A route's fixes share one stream session, so the Outbox shows them as one session. They go out 20 to a request, after everything else that
  waits.
- A workout can be edited, moved and deleted like a note, here and on the website. An edit can give it a place of its own. Reading the workout
  again from Health leaves the event as it is, and its route keeps the times and positions the watch recorded.
- "Delete everywhere" on a workout, and deleting one that was never sent, drop its route at once if it is still to come. "Clear sent" and
  "Remove from this phone" leave the workout on the published page, and its route still joins it there. A workout that left the phone before the
  server received it is on no page, so the server's answer drops its route. A route already read stays when its workout is deleted, here or on
  the website. Deleting its session in the Outbox takes it off the trip's line.
- A workout whose trip is [marked deleted](#a-trip-marked-deleted) counts as outside a trip, and stays out if a deletion that waited is
  discarded or refused later. Once the server has deleted a trip, the routes still to come to it are dropped. While the deletion waits on
  the phone they wait too, however long, because the trip can come back.
- Without access to Health, as in a build without the HealthKit entitlement, the switches turn themselves off and Settings shows the reason.
  The import notes when it went off, as it does when you turn it off, so turned back on during the same trip it leaves out the workouts
  recorded meanwhile. A refusal on the permission sheet looks like no workouts, and the status line says "No workouts found". Settings →
  Privacy & Security → Health → Event Producer changes the answer. On a device without Health data the workout switch is disabled, with the
  reason beneath it.
- The overlap rule also counts the phone's fixes that have left it, whatever removed them. `EventStore.remove` keeps the stretches such fixes
  cover, split wherever two of them are more than 2 minutes apart, so a route stays off a stretch the owner deleted and still fills a gap
  inside it, such as an hour in which the phone lay still and took no fix. A build without the workout import kept no such record, so a route
  can fill the stretches its removed fixes left.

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

During a trip started with Publish while live off, the Blog tab opens the home page and its badge reads HELD, until the trip ends or the
server reports that the owner released it on the website.

Events live in SwiftData. Attachments are files in `Application Support/Blobs`, and the latest 500 bot replies are in
`Application Support/inbox.json`. A voice memo that was not sent lies in `Application Support/UnsentMemos`, beside a JSON file with the time and
place of its recording. Settings, trips, zones, whether tracking is on, the workout import's start, the times it was off, its
anchor and routes still to come, and the stretches of the phone's track whose fixes were removed are in `UserDefaults`.

The Outbox needs every event for its list, and tracking saves one every few seconds.
[OutboxFeed.swift](BasicEventProducer/Features/Outbox/OutboxFeed.swift) reads them only while the Outbox is on screen, with a rest after each
reading that lasts at least half a second. A `@Query` over all events reads them after every save, also behind another tab and while the phone is
locked.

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

[ScreenHost.swift](BasicEventProducerTests/ScreenHost.swift) shows a screen in a window, uses its buttons and switches and reads its labels as
VoiceOver does, for tests of what a screen does and says. [SilentLocationManager.swift](BasicEventProducerTests/SilentLocationManager.swift) stands in
for iOS's location manager there, so each test answers the requests for a position itself.
[SilentMicrophone.swift](BasicEventProducerTests/SilentMicrophone.swift) stands in for the microphone, which a simulator would borrow from the Mac.

| Area | Files in `BasicEventProducerTests/` |
| --- | --- |
| Wire format and batching | `EnvelopeBuilderTests`, `BatchPolicyTests` |
| Sending and resending, cancelling a file of up to 4 MiB | `EventProducerTests`, `ResendPolicyTests`, `BackgroundTimeTests`, `BackgroundUploaderTests` (cancelling an upload) |
| Files over 4 MiB: upload links, progress, cancelling | `LargeAttachmentTests` |
| Edits, deletions | `EventRevisionTests`, `ServerValuesTests` (accepted, refused and discarded edits), `EventDraftTests` (the edit sheet while its event changes), `EventTimeEditTests`, `PlaceEditTests`, `OutboxDeleteConfirmationTests` |
| Stores saved before `Event` gained an attribute | `EarlierStoreTests` |
| Privacy zones | `ZoneFilterTests`, `ZoneSyncTests`, `PolygonZoneTests`, `ZoneGeometryTests`, `PrivacyZoneStoreTests`, `PrivacyZoneEditorTests`, `PrivacyZoneMapOverlayTests`, `MissingZonesScreenTests` (screens of a phone that cannot read its zones) |
| Location | `LocationServiceTests`, `LocationScreenTests` ("Capture location now" when no fix comes), `CaptureLocationPolicyTests`, `LocationStreamEngineTests` (tracking, what a launch does with it, and a launch for a new workout) |
| Library photos and videos | `MediaOriginTests`, `LibraryCapturePlanTests` |
| Video preparation and length | `VideoOptimizerTests` (re-encodes a clip it writes with an iPhone's metadata), `VideoLengthTests` |
| Voice notes | `AudioRecorderTests` (length, interruptions, the screen during a recording), `UnsentMemoTests` (a memo that was not sent) |
| Trips, tabs, live mode | `TripManagerTests`, `TripPauseTests`, `TripLifecycleTests`, `PublishWhileLiveTests`, `OutboxSectioningTests`, `OutboxGroupingTests` (the rows of a tracking session), `OutboxFeedTests` (when the Outbox reads the events), `OutboxScreenTests` (deleting an unsent event with a swipe, the list after another tab was in front, the count of waiting events), `EventDetailTests`, `InboxReadStateTests`, `BlogURLTests`, `BlogWebViewTests`, `LiveModeTests` |
| Events edited or deleted on the website | `EventStateTests` (`EventStateClientTests`, `EventStateServiceTests`), `EventStateScreenTests` |
| Trips released, renamed or deleted on the website | `TripStateTests` (`TripStateClientTests`, `TripStateServiceTests`) |
| Deleting a trip | `TripDeletionTests`, `TripDeleteConfirmationTests`, `TripDeletionScreenTests` (from the Outbox's menu to the dialog's answer), `RemovedEventScreenTests` (screens left open on events that are removed), `InboxDeletionTests` (replies that leave with their trip or question) |
| Captures saved after their trip was deleted | `LateCaptureTests`, `LateCaptureScreenTests` (every capture screen) |
| A phone without room for the file of a capture | `FullPhoneTests` |
| Apple Watch workouts | `WorkoutIdentityTests`, `WorkoutActivityTests`, `WorkoutEnvelopeTests`, `WorkoutImportPlanTests`, `WorkoutRoutePlanTests`, `WorkoutRouteBacklogTests`, `WorkoutImporterTests`, `HealthKitWorkoutSampleTests`, `EventStoreImportTests`, `WorkoutScreenTests` (its row, screen, edit sheet and deletion in the Outbox, the import's section in Settings, and the import as the app comes to the front) |
| AI prompts | `ModelChoiceTests`, `ReasoningEffortTests`, `AppSettingsLLMTests` |

### Without AWS

To watch uploads arrive, run the mock server on a Mac on the same Wi-Fi:

```bash
python3 tools/mock_server.py   # listens on :8080, prints each event, saves attachments to ./received_blobs/
ipconfig getifaddr en0         # the Mac's address
```

Set the produce URL to `http://<address>:8080/produce`. The app derives `/uploads` from it, and the mock hands out links that point back at
itself, stores PUT files under `./received_blobs/uploads/`, and answers 409 `upload_missing` to an event that names a file it never received
([tools/README.md](../tools/README.md#mock-server)). The mock handles uploads only: privacy-zone syncs and the checks of trips and events fail
against it, and the phone keeps its zones, trips and events as they are. The route of a workout sent to the mock keeps waiting.

## Adding a new capture type

1. Add a case with a label and icon to `EventType` in [EventKind.swift](BasicEventProducer/Models/EventKind.swift), and its wire name to
   [EnvelopeBuilder.swift](BasicEventProducer/Core/EnvelopeBuilder.swift). Extend `EnvelopeBuilderTests`.
2. Write a view in `Features/` that declares `@OpenedTrip private var openedTrip`, then calls
   `store.create(..., trip: .capture(openedDuring: openedTrip))` and `producer.submit(...)`.
   [NoteComposerView.swift](BasicEventProducer/Features/Notes/NoteComposerView.swift) is a short example. Add the view to
   `LateCaptureScreenTests`, which saves from every capture screen after its trip was deleted.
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
| One unsent voice note | The next recording replaces it, after a question. |
| One library item at a time | Use the [import-old-photos skill](../.claude/skills/import-old-photos/SKILL.md) to add a folder of photos as a past trip. |
| On-device AI needs Apple Intelligence | It runs on an iPhone 15 Pro or later. Other phones, including the iPhone 12 Pro, show the reason it is unavailable. The Apple cloud option needs iOS 27 and a build from Xcode 27. |
| Free Apple ID signing | The app stops launching 7 days after it was installed. A paid developer account extends this to a year. |
| Bluetooth Low Energy only | iOS gives apps no access to classic Bluetooth serial or wired UART. Bridge such a device to BLE. |
