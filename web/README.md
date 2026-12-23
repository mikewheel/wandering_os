# Trip viewer

The website friends open to follow a trip. It is a React and MapLibre single-page app, deployed as static files to the same S3 bucket that holds the published trips. The page reads JSON files from that bucket and calls the ingest API only for owner actions.

| URL | Page |
|---|---|
| `/` | **Atlas**: a world map of every published trip, plus captures made outside a trip ("strays"). For the owner, also the trips friends do not see, and Edit and Delete on the strays. |
| `/trips/<tripId>/` or `/?trip=trips/<tripId>` | **Trip page**: map, event card and timeline for one trip |

![The trip graph, the published files the viewer reads, and what is left out of them](../docs/diagrams/story-graph-shapes.svg)

## Run it

```bash
npm ci              # once, at the repo root
cd web
npm run dev         # http://localhost:5173
```

Sample data is committed, so no backend or cloud account is needed. Map tiles load from the internet.

| Open | Shows |
|---|---|
| `/` | The atlas, with two sample trips and three strays, one of them a voice note |
| `/?trip=fixtures/sf-archived` | A finished trip with a voice note and its transcript |
| `/?trip=fixtures/sf-live` | A trip with no end ([how to see it live](#see-live-mode-locally)) |
| `/?trip=fixtures/sf-video` | A short trip with a video. The footer's trip list leaves it out. |

## Entry points

1. [index.html](index.html) loads [src/main.tsx](src/main.tsx), which renders `App` from [src/App.tsx](src/App.tsx).
2. `App` reads the URL and saved settings with `readConfig` ([src/config.ts](src/config.ts)) and picks the page.
   - **Atlas:** renders `AtlasView`, which loads its own data. With an owner token stored, it also lists the owner's hidden and held trips ([Hidden and held trips on the homepage](#hidden-and-held-trips-on-the-homepage)).
   - **Trip:** fetches `data.json` and `live.json`, then renders `Viewer`. `Viewer` holds the last fetched data, the owner's accepted changes, the live polling and the owner token, and lays out the page.
   - **Trip that fails to load:** shows the error. On a `trips/<id>` path the error screen is `TripLoadError`, which has the owner gear and Re-publish ([Bring back a hidden trip](#bring-back-a-hidden-trip)).

[src/README.md](src/README.md) maps the components, hooks and libraries.

## Data

| File | Used for |
|---|---|
| `<trip>/data.json` | Trip name, summary, stats, UTC offset, route, stays and events |
| `<trip>/live.json` | Live or archived, and the time of the last event. Optional: `trip.status` in `data.json` is the fallback. |
| `atlas/data.json` | The atlas: a simplified route and counts per trip, and the strays |
| `trips/index.json`, or `fixtures/index.json` on a sample trip's page when no trip is published | The trip list in the footer |

The [publisher](../services/publisher/README.md) writes all of them except `fixtures/`. [src/types.ts](src/types.ts) and [src/lib/atlas.ts](src/lib/atlas.ts) define the shapes the viewer expects.

Photo and recording paths in `data.json` and `atlas/data.json` are relative to the folder that holds the file, such as `assets/<eventId>.jpg` or `assets/<eventId>.m4a`. The page's own address can be in another folder, as with `/?trip=trips/<tripId>`, so the viewer resolves each path against the file's folder:

- trip photos, posters and recordings in `resolveTripAssets` ([src/lib/media.ts](src/lib/media.ts)), as `data.json` is fetched
- stray photos and recordings with `atlasAssetBase` ([src/lib/atlas.ts](src/lib/atlas.ts)), as the stray list renders and a stray's popup opens

## Trip page

The map, the event card and the timeline show the same selected event. Selecting an event in one moves the other two.

- **Select:** click a map marker, swipe or page the card, drag the timeline, or press ←, →, Home or End.
- **Link to an event:** the address bar always ends in `#e=<eventId>` for the selected event.
- **Timeline:** dots are evenly spaced, one per event. The strip below them shows true time, with stays as shaded bands.

### Voice notes and videos

A voice note or video whose file was published has `media` in `data.json`: the file's path, its length and a video's size. The card shows the browser's own player, the length in the type badge and the transcript, when there is one, as text under the player. An event without `media` has no player: a voice note shows its caption and any transcript, and a video its poster and caption.

- While a player has focus, ←, →, Home and End go to the player and the card stays.
- A swipe that starts on a player leaves the card in place.
- Playing a recording on a live trip stops following, as moving back does, and **Jump to live** resumes it.
- A video loads nothing but its poster until it plays. Without a poster it loads its first frame.
- On the atlas, stray voice notes and videos play in the stray list and in their map popup.

[src/README.md](src/README.md#voice-notes-and-videos) maps the code.

### Live trips

A trip counts as live when its status is `live` and its last event is less than 6 hours old.

- The page fetches `data.json` and `live.json` every 30 seconds and shows what they hold: the events, the route, the stays and the header.
- A viewer on the newest event follows along as events arrive. Moving back, playing a recording or opening an owner dialog from the card stops that, and **Jump to live** resumes it.
- After 15 quiet minutes a banner says when the last event arrived.

The atlas and the trip list follow the same 6-hour rule, so a trip that never ended stops showing as live. The atlas refetches every 30 seconds while any trip on it has status `live`.

When a fetch takes away the button or link that has the keyboard focus, the focus goes to the new card on a trip page, and to the list's heading on the homepage. The page does not scroll.

The intervals are `POLL_MS` in `App.tsx` and `AtlasView.tsx`, and `STALE_THRESHOLD_MS` and `LIVE_MAX_AGE_MS` in [src/lib/staleness.ts](src/lib/staleness.ts).

## Owner mode

Click the gear on the homepage or a trip page and paste an owner token, created with `just mint-token --role owner --label <name>`. Opening any page with `?token=<token>` does the same, and the iPhone app's Blog tab signs in that way. The browser keeps the token until you click **Sign out**.

| Action | Where | Request |
|---|---|---|
| Insert a note between two events | **+ insert here** on the card | `POST /v1/produce`. The note's time is halfway between its neighbors, and `meta.recalledAt` records when it was written. |
| Edit a note, caption, summary or workout text, or rename the trip | **Edit …** or **Rename trip** under the card | `POST /v1/produce` with an `event_edit` that names the event in `meta.targetEventId`. An empty caption or note clears it; a trip name cannot be empty. |
| Change an event's time or place | **Time** and **Place** in the edit dialog of a note, photo, voice note, video or workout | The same `event_edit`, with `meta.newCreatedAt` for a new time and `meta.place` (`{lat, lon}`, or `null` to remove the event's own place). One Save sends one event with the fields that changed, and `text: null` when the text stays. |
| Delete an event | **Delete …** under the card, or in its edit dialog, then **Delete** in the confirmation | `POST /v1/produce` with an `event_delete`. The confirmation names the event by its first words and time, and says so when the bot's reply to it goes too. The event leaves the page, the map and the MCP tools; the archive keeps it. |
| List the hidden and held trips | The homepage, under the map | `GET /v1/trips` |
| Re-publish, or bring back a hidden trip | Gear panel, the page of the hidden trip, or the homepage's list. A trip that friends do not see asks first, with **Publish now**. | `POST /v1/trips/<id>/publish` |
| Unpublish | Gear panel, then **Unpublish** in the confirmation | `DELETE /v1/trips/<id>`. Hides the trip from the website and MCP and keeps the archived events. |
| Delete a trip that has ended | **Delete trip…** in the gear panel or on the page of a hidden trip, or **Delete…** in the homepage's list, then **Delete trip** in the confirmation | `POST /v1/produce` with a `trip_delete`. The trip's page, its homepage entry and its MCP answers go; the archive keeps its events. |
| Edit or delete a stray | **Edit …** or **Delete …** under the stray in the homepage's list, or in its map popup | `GET /v1/events/<id>` for the whole text, then `POST /v1/produce` with an `event_edit` or `event_delete` |

The requests are in [src/lib/owner.ts](src/lib/owner.ts). The API is on a different origin, so it has to allow the website through CORS. Every owner request stops waiting after 35 seconds (`OWNER_REQUEST_TIMEOUT_MS`), a little longer than the API's own 30-second limit, and then says the request may still have gone through. All of them are safe to repeat: a note, edit or delete sent again after a failure keeps its `eventId`, and the API answers a repeated `eventId` as a duplicate.

The confirmations and forms are dialogs drawn by the page. The Blog tab's web view answers the browser's own `alert`, `confirm` and `prompt` without showing them, and a confirm comes back as Cancel, so the site calls none of them. A confirmation ignores a confirm press that starts in the first half second, and an ignored press starts the half second again, so a double-click or double-tap on the button that opens it does not confirm. The half second passes only while the page responds. A key held down is one press, which starts when the key goes down. [src/README.md](src/README.md#dialogs) describes the dialog components.

Below 900 px and on touch screens, the gear, the controls in its panel, the link to the homepage after a delete, the buttons on the card, the trip names and buttons in the homepage's list, and the buttons under each stray are at least 44 px high, as the dialog buttons are.

### Closing a dialog while its request runs

On a weak connection an answer can take the full 35 seconds. While a request runs, the dialog that sent it has **Close** in place of Cancel. Close and Escape take the dialog off the page, and the request goes on. While the page stays open, it says what is running and how it went:

| The dialog of | Where the page says it |
|---|---|
| Edit, Delete or **+ insert here** on a card | The status line under the card, which names the event by its first words and time |
| Edit or Delete under a stray | The line under the "Stray captures" heading, which names the stray, and next to the stray's buttons in the list and the popup |
| Re-publish, Unpublish or Delete trip… in the gear panel | The panel. While it is closed, the status line under the card, and the gear, which has a blinking ring while the request runs and a red "!" after a failure |
| Re-publish or Delete… in the homepage's list | The trip's row, or the line under the list's heading once the row has left |
| Re-publish or Delete trip… on a hidden trip's page | The status line under the buttons, or the one under the card when the trip comes back |

- The button of an event, a gap or a stray shows its dialog again, with the request that runs or why it failed, and with the text, time and place as they were left. A retry that changes none of them sends the same event. An insert goes by the time of its note: the gap that has this time shows it again, also after an event beside it was deleted or moved. The status line keeps a failure until the dialog shows again, until the page shows what was sent (then only the answer was lost), or until the page has no button that leads back to it, as after a delete of the event.
- A trip's button reads "Publishing…", "Hiding…" or "Deleting…" until the answer is in, and none of the trip's buttons takes a press meanwhile. A failure stays until the trip's next request.
- A change that goes through behind a closed dialog shows on the page, and leaves the selected card, the map, the scroll position and the focus where they are. When it takes the focused button away, the focus goes to the card, the list's heading or the link to the homepage, and the page does not scroll there.
- Closing a delete asked in the edit dialog closes both.
- The browser goes on with the request when the owner leaves or reloads the page (`keepalive` in [src/lib/owner.ts](src/lib/owner.ts)). No page then says how it went. An event of more than 32,000 bytes ends with the page, since browsers limit the size of such requests.
- A dialog closed less than half a second after its request failed hands the failure to the page too (`UNREAD_MS` in [src/hooks/useDialogRequest.ts](src/hooks/useDialogRequest.ts)): the press was meant for the running request.

### Edits and deletes

The buttons under each card follow the type, by the rules in [src/lib/ownerRules.ts](src/lib/ownerRules.ts), which mirror `services/shared/src/revisions.ts`:

| Card | Buttons |
|---|---|
| Note | Edit note, Delete note |
| Photo, voice note, video | Edit caption; Delete photo, Delete voice note or Delete video |
| Workout | Edit text, Delete workout |
| Trip summary | Edit summary, Delete summary |
| Trip start | Rename trip |
| Bot reply, pause, resume | Delete reply, Delete pause marker, Delete resume marker |
| Trip end | none |

The edit dialogs of notes, photos, voice notes, videos and workouts also have [Time and Place](#time-and-place).

The publisher writes a change into `data.json` within a minute or two, and the page shows it before then:

1. On the API's `202`, the page draws the change over the last `data.json` it fetched: the new text, time or place, the event gone, or the inserted note, selected. A deleted question to `@bot` takes the reply off the page with it, as the publisher does. The card says "updating the public page…", and the status line under it says when the public page should catch up.
2. The page fetches `data.json` again 5, 12, 25, 40, 60, 90, 120, 150 and 180 seconds after the newest change, after a Re-publish from the gear, and after a change that failed without an answer or with a `5xx`, since the API may have stored it (`REFETCH_DELAYS_MS` in [src/lib/ownerChanges.ts](src/lib/ownerChanges.ts)). On an archived trip, which does not poll, these are the only fetches after the first.
3. Each fetch drops the changes that the file shows. A delete counts once the file has neither the event nor a bot reply to it. Once no change is left, the status line says "The public page is up to date."
4. A change the file has not shown three minutes after the API accepted it (`OVERLAY_TTL_MS`) leaves the page. If the file then shows another text, time or place than it did when the change was sent, a newer edit made on the phone replaced the change, and it is done. The status line counts the other changes until a later fetch shows them; the page of a live trip fetches every 30 seconds. **Re-publish** in the gear panel runs the full publisher, which applies every edit and delete the API holds.

A refused change keeps its dialog open with the API's reason after the action's name, such as "Edit failed: a trip needs a name". A `401` or `403` adds "Check the owner token in the gear menu." A `5xx` says trying again is safe, since the server may have stored the change before it failed. A request that cannot reach the API or gets no answer says the same after the action's name, as in "Edit: couldn't reach the API at …", since the API may have stored the change.

Readers see a change once the publisher has written it and CloudFront's copy of `data.json` has expired, which takes up to 30 seconds more. The app shows it once the event's screen opens there and asks the API ([app/README.md](../app/README.md#an-event-edited-or-deleted-on-the-website)).

### Time and place

The types that `canMove` allows in `services/shared/src/revisions.ts` can take a new time and place: notes, photos, voice notes, videos and workouts. [src/lib/ownerRules.ts](src/lib/ownerRules.ts) mirrors the rule, so trip start and end, summaries, pauses, resumes and bot replies keep theirs.

| Field | Behavior |
|---|---|
| Time | Shows and reads the clock at the trip's UTC offset, `trip.tzOffsetMin` in `data.json`, under the label "Trip time (UTC−07:00)". When the reader's zone differs, the line beneath gives the time as the card shows it. A page published without the offset uses the browser's zone and says "Your time zone". The field works to the second. A value without seconds, which Chromium holds for a time at :00, names :00, and the event keeps its own milliseconds. The iPhone's picker sets whole minutes, so there the event keeps its own seconds too, and its own minute picked again is no change. When its seconds are outside the trip or past now in the picked minute, it takes :00, or the trip's start or end when :00 is outside the trip too. |
| Time limits | The trip's start, and its end or now for a trip still under way. The dialog refuses a new time outside them, as the API does, and shows the API's reason when it still refuses. An event whose own time lies outside them can still take a new text or place. |
| Place | `PlacePicker`: a small map with a pin fixed at its center, and latitude and longitude fields to six decimals. Pan the map with a mouse or two fingers, click or tap a spot, type coordinates, or paste "37.8024, -122.4058" into either field. One finger and the plain mouse wheel scroll the dialog, so a swipe to reach Save leaves the place alone, and a hint over the map names the gesture to use instead. Cmd or Ctrl with the wheel, or a pinch, zooms and keeps the place. The map takes the trip map's basemap, and shows the route and the event's current place as a ring. A button in its corner opens and folds the map credit. Without WebGL the fields work alone. |
| Remove place | For a place of the event's own. Sends `place: null`. The publisher then puts the event at the route's point nearest its time, when there is one within 15 minutes, and marks that place with `coordsFrom: "route"` in `data.json`. A marked place has no button; a line says that the event follows the route. On a page published before the mark existed the button shows for every place, and leaves an event without one of its own where it was. |

After Save, a moved event takes its new position in the list and stays selected, and the map eases to a new place it does not show. The page counts a change as published when `data.json` shows it:

- A new time: the same instant.
- A new place: coordinates within 0.00001° of the pick, without the route's mark. The publisher passes every place through the privacy-zone scrub, which shows a mask zone's decoy, or no place inside a drop zone. When the file shows the event at another place without the mark, neither the pick nor one it had before, the change is done, and the status line says "The public page shows a different place. A privacy zone may cover the one you picked, or a newer edit replaced it."
- A place corrected before the file shows the first pick: the corrected pick. Any other place without the mark counts only after three minutes, since it can be the first pick's decoy.
- A removed place: no place, or one the file marks as the route's, also when that is the spot the event had.

A new place that the file has not shown after three minutes leaves the page. While the file still shows an earlier place without the route's mark, the status line says why it can, and points to Re-publish for a change that has not reached the file:

| Change | The file still shows | The status line says |
|---|---|---|
| A pick | The place the event had, or a pick the change replaced | A privacy zone may cover the spot; if not, Re-publish |
| Remove place | The place the event had | An event without a place of its own sits on the route at the point nearest its time, which is where a lent place comes from; if the event had its own place, Re-publish |

In two cases the file shows that the change has not reached it, and the status line says "The public page does not show 1 change yet. Reload to check, or Re-publish from the gear menu.":

- After a pick for an event without a place of its own, the file still marks the event's place as the route's. If the event had its own place, the mark means that a newer edit removed it, and the change is done.
- After a Remove place that replaced a pick the file did not show yet, the file shows that pick, the event's own place.

The editor and the card can show different clock times for one event: the card shows the reader's zone. A trip that crosses time zones has one offset, the one its start recorded.

### Re-publish from the gear panel

A trip can be hidden or deleted on another device while its page is open. The gear asks `GET /v1/trips/<id>` about the trip when its panel opens, and again at each press on **Re-publish**. The button reads "Checking…" for up to 5 seconds (`CHECK_WAIT_MS` in [src/components/OwnerMode.tsx](src/components/OwnerMode.tsx)), and then:

| The answer | Re-publish |
|---|---|
| Friends see the trip | Publishes |
| The trip is hidden or held | Asks first. The question says what publishing does, as on [a hidden trip's page](#bring-back-a-hidden-trip). |
| None in 5 seconds, a refusal such as a `403`, or a reason to withhold the trip that the site does not know | Asks first, and says that the trip will show at once, even if it is still live |
| `410`: the trip was deleted | Goes, with the other buttons. The panel says "This trip was deleted." with a link to the homepage, and the page behind stays to read, as after [a delete from the gear](#delete-a-trip). |

- After an Unpublish from the gear, Re-publish asks without the check until the API has accepted a publish: an Unpublish that failed can still have hidden the trip.
- The question opens only while the panel is open and no control outside the trip's buttons has the focus. Otherwise a note in the panel, or in the status line under the card, says that nothing was published.
- The newest answer also decides whether the panel offers **Delete trip…**.

### Delete a trip

**Delete trip…** sends a `trip_delete` for the trip. It is offered for a trip that has ended: in the gear panel of a published trip's page, on the page a hidden trip shows the owner, and as **Delete…** for a hidden trip in the homepage's list.

- A live trip, and one held until it ends, has no Delete. The gear panel and the hidden trip's page say to end the trip on the phone first: the phone goes on capturing into a live trip, and the API accepts a `trip_delete` for one.
- The confirmation names the trip, with its dates in the homepage's list and on a hidden trip's page, and says that its page, its homepage entry and its MCP answers go, that the private archive keeps its events, and that this cannot be undone. Its button reads **Delete trip**.
- The envelope is built on the first confirmed press and sent again on a retry, so a repeat after a failure reaches the API as a duplicate. A refusal stays in the dialog, with "Check the owner token in the gear menu." for a `401` or `403`.
- After the API's `202`, the gear panel and the hidden trip's page say the trip is deleted and its page goes within a minute, with a link to the homepage, which takes focus. The homepage's list drops the row at once and gives the trip's name and dates in the line under its heading.
- The page behind the gear stays to read until the reader leaves it, with the owner's changes it showed. The owner's buttons and any open dialog go, the status line says nothing of changes that wait for the public page, the page no longer counts as live, and it fetches `data.json` no more.
- The gear keeps the envelope, and whether the API accepted it, while the page is open, so a panel closed and opened again still says the trip is deleted, and a retry from it sends the same envelope.

docs/UNPUBLISH_PLAN.md describes a restore from the archive.

### Hidden and held trips on the homepage

With a token stored, the homepage asks the API for the owner's trips (`GET /v1/trips`) and lists, under the map, the ones friends do not see. On a phone it comes between the map and the published trips.

| Label | Trip |
|---|---|
| Hidden | Unpublished. Its page shows the load error. |
| Held until it ends | Started with "Publish while live" off. The publishers write nothing for it until its `trip_end`. |

- Each name links to the trip's page (`/?trip=trips/<id>`), whose error screen offers Re-publish too.
- Under the name are the trip's dates, with the hours for a trip of one day. The app names a trip after its place and month unless the owner types another name, so several can share one; the confirmations give the dates too. On a phone the buttons go under the dates when they would leave the name too little room.
- **Re-publish** sends `POST /v1/trips/<id>/publish`. On the API's `202` the row says the trip is being published, and the list asks the API again 30 seconds later, when the trip has left it. A Re-publish or a delete that failed says why in the row until the trip's next request.
- Re-publish first asks in a confirmation that names the trip and says what publishing does: a held trip shows on the site while it is live, and its hold cannot be put back. The button reads **Publish now**, and Cancel sends nothing.
- A hidden trip that has ended also offers **Delete…** ([Delete a trip](#delete-a-trip)). A deleted trip leaves the list at once, and later answers that still list it do not bring it back. So does a trip that was deleted elsewhere before, once the API refuses its Re-publish (`410`).
- When a trip leaves the list because friends now see it, a line under the heading says so, such as "Porto is no longer hidden." If the row had keyboard focus, focus moves to the heading.
- The list also asks every 30 seconds while the atlas polls, which it does while a trip on it is live. Without a live trip, a re-published trip shows on the atlas after a reload. While a confirmation is open or its request runs, the list stays as it is, and the newest answer shows after that.
- When the page opens with no hidden or held trip, or the request fails, the homepage shows no list. A list that empties later stays and says "No trip is hidden or held." A `401` or `403` shows the API's refusal and "Check the owner token in the gear menu." in its place.
- A visitor's homepage, and one without an API address, send the API nothing. The list comes from the API alone, so nothing of it is in the published files. A trip removed by `trip_delete` is not listed.

### Bring back a hidden trip

After Unpublish the trip's files leave the site, so its page shows the load error. During a trip that is the page the Blog tab opens (`/?trip=trips/<id>`). Once the trip has ended, the Blog tab opens the homepage, where the owner finds the trip in the list of hidden and held trips. When the path names a trip, the error screen has the owner gear:

| Who | Sees |
|---|---|
| Visitor | The error and the gear. The text is the same for a hidden trip as for one that does not exist. |
| Owner, with a token stored | The error, and below it **Re-publish** with a line on what it does, and **Delete trip…** for a trip that has ended. A token can be pasted in the gear on this screen too. |
| Owner, with no API address | A line saying the page has no API address, in place of Re-publish (`npm run dev` without `?api=`) |

The owner's screen asks `GET /v1/trips/<id>` about the trip. Re-publish asks first, as in the homepage's list, and the question says what publishing does by the answer:

| The answer | The question says |
|---|---|
| Held | "It is held until it ends. Publishing shows it on the site now, while it is live, and the hold cannot be put back." |
| Live | "It will show on the site while it is live." |
| Ended | "It will show on the site." |
| Still out, or failed | "It will show on the site at once, even if it is still live." |

A trip that has ended gets **Delete trip…**, and one still live a line saying to end it on the phone first. After a delete the screen says so in place of Re-publish. For a trip that was deleted before, the API answers `410`, to the question about the trip and to Re-publish, and the screen says "This trip was deleted." with a link to the homepage in place of Re-publish. In both cases the screen stops looking for the trip, a load that was still out does not bring it back, and the error drops its line "Reload the page to try again, or see all trips."

After the API accepts Re-publish, the page waits for the trip:

- It loads `data.json` again 10 times in the two minutes after the API's answer, a few seconds apart at first and 20 seconds apart at the end (`REPUBLISH_LOOK_TIMES_MS` in [src/lib/republish.ts](src/lib/republish.ts)). Each load starts on time, whether or not the ones before it have answered. The publisher runs after the API has answered and writes `data.json` once the trip's photos are in place, and CloudFront keeps the error for a missing file for 10 seconds at most.
- A status line, a polite live region, says it is waiting. The trip renders as soon as a load succeeds, or once an open confirmation and its request are done, without a reload, and a second live region, which `App` keeps on the page across the change, says `<trip name> is published again.`
- When the last load fails, or 10 seconds after it started if it has not answered (`REPUBLISH_GIVE_UP_MS`), the status line says the trip has not come back, and **Try again** appears under it. Try again looks for the trip for another two minutes and sends nothing: a trip with many photos can take longer than two minutes to publish, and Lambda retries a failed publisher run twice on its own. **Re-publish** stays on the screen to send the publish again.
- A Re-publish or a delete that failed says why, such as `Publish failed: no trip <id>`, in the status line until the next request, or until the wait from an earlier accepted Re-publish ends. One with no answer in 35 seconds says there that it may still have gone through.

The screen leaves out Unpublish, which stays on the trip page, where the owner sees the trip before hiding it: the screen also shows for a trip that is still public when its data fails to load, on a network error for example. Fixture paths (`fixtures/...`) keep the plain error without owner mode.

An Unpublish that the API answers with an error (a 500) can stop after the trip's files are gone. Its page then shows the error screen, while `trips/index.json` or the homepage atlas can still list the trip. Sending Unpublish again finishes the takedown:

- Press **Unpublish** again in its dialog, which stays open after an error, before leaving the trip page.
- After a reload the page offers no Unpublish. Send `DELETE /v1/trips/<id>` with the owner token instead. A live trip also finishes on its next event, when the live publisher runs for the hidden trip.

### Strays on the homepage

With a token stored and an API address, each stray in the homepage's "Stray captures" list and in its map popup gets the buttons a trip page gives its type: Edit note or Edit caption, and Delete with the type's noun (`StrayOwnerActions` in [src/components/StrayOwner.tsx](src/components/StrayOwner.tsx)).

- The atlas keeps a 200-character excerpt of a stray's text, so **Edit** first asks `GET /v1/events/<id>` for the whole text and starts the editor from it. While the request is out the button reads "Loading…". When it fails, the editor stays closed and the line under the buttons says why, such as "Loading the text failed: not archived yet. Try again in a minute." for a stray the archiver has not stored yet. It also stays closed when the owner has moved to another control before the text arrives, such as another stray's editor.
- **Delete** asks in a confirmation that names the stray by its first words and time, or by its type when it has no text, and says so when the bot's reply to it goes too. It sends an `event_delete`.
- Both send `tripId: null`, and the API files the change under the stray.
- A stray's popup opens above the stray, and the map eases until the whole popup shows below the basemap menu. It also zooms in where the edge of the world would cut the popup off. On a small map, as on a phone held sideways, the photo or video in it shrinks and a long text scrolls above the buttons, which stay in view.
- An accepted edit shows at once in the row, the popup and the marker's label, as the atlas would show it: the first 200 characters, or the type's name for an empty text. A deleted stray leaves the list, the map and the count, and focus moves to the "Stray captures" heading, under which a line names the stray and says the public homepage drops it within two minutes. A deleted question to `@bot` takes the bot's reply along, which the atlas marks with the question's id (`replyTo`).
- A change stays on the page until an atlas the page reads shows it ([src/lib/strayChanges.ts](src/lib/strayChanges.ts)). The page reads the atlas again while a trip on it is live, and for three minutes after an edit or delete that failed without an answer or with a `5xx`. Each read drops a change that no atlas has shown within 3 minutes, as a trip page does, so a newer edit made on the phone shows. The line under the heading then counts the missing changes, as in "The public homepage does not show 1 change yet. Reload to check.", and goes once an atlas shows them all. A retry that the API accepts after the failure is less than 3 minutes old at the last read: if no atlas has shown it by then, it stays on the page until a reload. An edit counts as missing while the atlas has the text it had when the edit was sent; another text means that a newer edit replaced it. If a reload does not show a change, `just publish --atlas` rebuilds the atlas with every edit and delete.

## Configuration

The URL parameter wins, then the build-time variable, then the default.

| URL parameter | Build variable | Sets | Default |
|---|---|---|---|
| `trip` | | Folder on the site that holds the trip's `data.json`, relative to the site root. A value that could name another site or another folder loads `fixtures/sf-archived`. | none (atlas) |
| `style` | `VITE_MAP_STYLE` | Map style: `liberty`, `bright`, `positron`, `dark`, `fiord`, `osm`, or a style URL on a host that the [Content-Security-Policy](#content-security-policy) allows | The last one picked on the map, then `liberty` |
| `api` | `VITE_API_BASE` | API used by owner mode. A production build takes the parameter only as a path on the site's own origin, such as `/mock-api`, or as an address on the origin of its own API, since owner requests carry the owner token. Any other value leaves owner mode without an API. | `https://api.travel.michaelwheeler.ai` in builds, empty in `npm run dev` |
| `mcp` | `VITE_MCP_URL` | MCP address shown in the footer | `<this site>/mcp` |

The page loads a trip's files only from its own origin, since owner mode's Edit and Delete act on the event ids those files hold. A `trip` value loads `fixtures/sf-archived` when it:

- holds `..`, `:`, `//`, a backslash, a control character, or `%2F` or `%5C` in either case. The browser's URL parser reads `\` as `/` and drops tabs and line breaks, so such a value can name another host.
- comes back changed from the URL parser, as a dot segment (`.` or `%2e`), a space, `?` or `#` does.

The id in a `/trips/<id>/` address goes through the same check, `sanitizeTripPath` in [src/config.ts](src/config.ts).

With an empty API address, owner actions show an error. Pass `?api=<base URL>` to try them in development. In every build, an address without a scheme counts as a path on the site, so one that names another host, such as `//host`, also gives an error and sends nothing.

The browser's localStorage holds the owner token (`wos.ownerToken`) and the chosen map style (`wos.mapStyle`).

## Content-Security-Policy

CloudFront sends four security headers with every page and trip file, and `npm run preview` sends the same ones, so the browser tests run under them. `npm run dev` sends none, because React's live reload runs an inline script. [src/securityHeaders.ts](src/securityHeaders.ts) holds the values.

| Header | Value |
|---|---|
| `Content-Security-Policy` | The policy below |
| `Strict-Transport-Security` | `max-age=31536000`, one year, for this host alone and with no preload |
| `X-Content-Type-Options` | `nosniff` |
| `Referrer-Policy` | `strict-origin-when-cross-origin`, so other hosts see the site's origin and none of a page's path or query, which can hold the owner token |

The policy lets the page load:

| Resource | From |
|---|---|
| Scripts, stylesheets, fonts, recordings and videos | The site |
| Images | The site, and `data:` URLs: the favicon and MapLibre's control icons |
| Requests (`fetch`) | The site; the owner API, `DEFAULT_API_BASE` in [src/config.ts](src/config.ts); `https://tiles.openfreemap.org`, for the map styles, tiles, sprites and fonts; `https://tile.openstreetmap.org`, for the raster fallback. MapLibre fetches every tile, raster ones included. |
| Workers | The site, which serves MapLibre's worker file |

It blocks plugins (`object-src 'none'`), other sites framing the page (`frame-ancestors 'none'`), and a `<base>` element or a form that points to another site.

To let the page load from a new host:

1. Add the host to the matching directive in `DIRECTIVES` in [src/securityHeaders.ts](src/securityHeaders.ts): `connect-src` for anything the page or MapLibre fetches, map styles and tiles included, `img-src` for an `<img>`.
2. Add the host to the expected sources in [src/securityHeaders.test.ts](src/securityHeaders.test.ts), which lists every source of every directive. The test reads the `connect-src` hosts from `DEFAULT_API_BASE`, `OPENFREEMAP_STYLES` and `OSM_RASTER_STYLE`, so a host that one of those constants names needs no change there.
3. Ship the policy with `backend-deploy.yml` before the viewer build that needs the host goes out with `web-deploy.yml`. CloudFront sends the headers, so the viewer's own deploy leaves them as they are.

A style URL in `?style=` on any other host fails to load, and the map falls back to the OpenStreetMap raster.

## Commands

Run these in `web/`.

| Command | Does |
|---|---|
| `npm run dev` | Development server with live reload |
| `npm test` | Unit tests (Vitest with jsdom) |
| `npm run test:e2e` | Browser tests (Playwright) in Chromium and WebKit. Builds the site and serves it on port 4173, or on the port in `WOS_E2E_PORT`. Run `npx playwright install chromium webkit` once first. |
| `npm run build` | Type-checks and writes the site to `dist/` |
| `npm run preview` | Serves `dist/` |

Each spec runs in Chromium and in WebKit, the engine of Safari and of the iPhone app's Blog tab. WebKit leaves out:

- `harness.spec.ts`, which tests Chromium's switches (`playwright.config.ts`)
- the swipes, two-finger drags and pinches in `owner-edit.spec.ts` and `stray-popup.spec.ts`, which reach the page through the Chrome DevTools Protocol ([e2e/fingers.ts](e2e/fingers.ts)), as Playwright itself can only tap
- the keyboard test in `republish.spec.ts`: WebKit's Tab key skips buttons, as Safari's does by default
- on Linux, the voice note and video tests in `media.spec.ts`. WebKit there plays media through GStreamer, which requests the files differently. CI runs that spec in WebKit on a Mac as well.

Browser test specs import `test` and `expect` from [e2e/harness.ts](e2e/harness.ts). Its `test` fails a test whose page:

- opens a native `alert`, `confirm` or `prompt`
- sends a request to the production site or its API. The preview serves a production build, whose owner mode sends to the production API unless `?api=` names another base, so a spec that uses owner mode opens the page with `?api=/mock-api` and answers that path with `page.route`. It reads the event of a `POST /v1/produce` with `producedEvent` from [e2e/produce.ts](e2e/produce.ts), which uses the API's own parser.
- breaks the [Content-Security-Policy](#content-security-policy). `watchContentSecurityPolicy` records each `securitypolicyviolation` event of a page and each console message that names the policy, which in WebKit covers workers too. In Chromium it also reads each page's DevTools log, where the page's workers write their violations from their first line on.

A spec that needs a map drawn without the network opens the page with `style=osm` and answers its tiles with `serveTiles` from [e2e/tiles.ts](e2e/tiles.ts).

A request to production also fails before it leaves the browser:

- `guardProduction` in the harness aborts it with a route on the test's context. A spec's own `page.route` runs first, and one that calls `route.continue()` sends the request on without reaching the harness's route.
- Chromium resolves neither the production site nor any host under it: `playwright.config.ts` launches it with `UNRESOLVED_PRODUCTION`, a `--host-resolver-rules` switch from `e2e/harness.ts`. A request that a spec's route passes on fails there.

WebKit has no such switch. There a request that a spec's route passes on with `route.continue()` reaches production, and the harness fails the test after the request has gone out, so a spec's route passes on only requests to the preview server.

A route handler that calls `route.fetch()` sends the request again from Node, outside both guards; the harness still fails the test.

[e2e/harness.spec.ts](e2e/harness.spec.ts) checks the dialog and production rules, the abort and the resolver rules. It also checks that every file Playwright runs, in subfolders of `e2e/` too, takes `test` from the harness, using Playwright's own file pattern, `TEST_FILES` in `playwright.config.ts`. [e2e/csp.spec.ts](e2e/csp.spec.ts) checks the policy rule, in a page and at a worker's first line, in both browsers, and that no worker starts from a `blob:` URL.

## Deploy

```bash
gh workflow run web-deploy.yml --ref main
```

[web-deploy.yml](../.github/workflows/web-deploy.yml) builds the site, syncs `dist/` to the bucket root and clears the CloudFront cache. Tests run separately, in [web-ci.yml](../.github/workflows/web-ci.yml).

The build goes up first, and `index.html` after it, with `Cache-Control: no-cache`: a browser may keep the page, and asks whether it changed on each load. A last pass deletes files that are missing from the build, except:

- `trips/*` and `atlas/*`, which the publisher owns. Removing those exclusions deletes every published page.
- `assets/*`, the scripts and styles of earlier builds, about 2 MB each. Their names carry a hash of their content, so builds do not overwrite each other's files. A page left open across a deploy, or taken from a browser's cache, asks for the files of its own build. MapLibre, for example, fetches its worker file again after iOS stops its workers in the background, and without that file the map goes blank until a reload.

CloudFront serves `index.html` for `/trips/<tripId>/` ([infra/lib/web-stack.ts](../infra/lib/web-stack.ts)), so `base` in [vite.config.ts](vite.config.ts) has to stay `/`.

## Troubleshooting

### See live mode locally

`sf-live` has fixed dates that are past the 6-hour limit, so it displays as a finished trip. To see it live, set `lastEventAt` in `public/fixtures/sf-live/live.json` to the current UTC time and reload, then discard the change. `npx playwright test -g "live mode" --headed` runs the live test in a visible browser.

### The atlas is empty under `npm run preview`

Vite answers requests for missing files with `index.html`, so the atlas gets HTML where it expects JSON. `npm run dev` falls back to the sample atlas. In the preview, open `/?trip=fixtures/sf-archived`.

### Browser tests run against an old build

Playwright reuses a server that is already listening on port 4173. Stop it and run the tests again. A second checkout on the same machine needs its own port: `WOS_E2E_PORT=4273 npm run test:e2e`.

### The map looks different or is missing

- If the vector style cannot load, the map switches to plain OpenStreetMap tiles.
- Without WebGL 2, the map area shows a message and the card and timeline still work.
- If the map draws no routes or stays and the browser console says `Worker failed to load`, MapLibre's worker did not start. When that happens as the page loads, the map also switches to OpenStreetMap tiles. The network panel shows the cause:
  - A request for `/assets/maplibre-gl-worker.mjs`, with no hash in the name: MapLibre was built without the URL of its worker file. [src/lib/maplibre.ts](src/lib/maplibre.ts) sets that URL, so import MapLibre from there.
  - A failed request for `/assets/maplibre-gl-worker-<hash>.js`: the file is missing from the site, or an extension or proxy blocked it.
