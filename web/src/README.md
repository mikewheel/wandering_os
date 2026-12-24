# Viewer source

`main.tsx` renders `App` in `App.tsx`. `App` shows `AtlasView` when the URL names no trip, and `Viewer` (same file) when it does. When a trip's `data.json` fails to load on a `trips/<id>` path, `App` shows `TripLoadError`, the error screen with owner mode.

```text
main.tsx
└── App                     settings, page choice, first fetch
    ├── TripLoadError       a trip page that failed to load: the error, the wait after Re-publish
    │   ├── OwnerGear           token entry
    │   └── TripAdminActions    Re-publish, and Delete trip… for a trip that has ended
    │       └── ConfirmDialog       "Publish Lisbon now?", "Delete Lisbon?"
    ├── AtlasView           homepage: world map, trip list, strays, owner token, owner changes to strays
    │   ├── OwnerGear           token entry
    │   ├── OwnerTripList       the owner's hidden and held trips, under the map
    │   │   └── TripAdminActions    Re-publish, and Delete… for a hidden trip that has ended, one per trip
    │   ├── BasemapSwitcher
    │   ├── MediaPlayer     a stray voice note's or video's player
    │   ├── StrayOwnerActions   Edit and Delete for a stray, in its row and in its popup
    │   └── StrayDialogs        the dialogs behind those buttons
    │       ├── StrayEditDialog     the stray's whole text
    │       └── DeleteEventDialog   "Delete this note?"
    └── Viewer              trip page: fetched data, owner changes, polling, owner token, selected event
        ├── HeaderIntro     name, dates, stats, summary
        │   └── OwnerGear       token entry
        │       └── GearTripActions     asks the API about the trip
        │           └── TripAdminActions    Re-publish, Unpublish, and Delete trip… for a trip that has ended
        │               └── ConfirmDialog   "Unpublish this trip?", "Delete SF · Jul 2026?"
        ├── MapView         route, stays, event markers
        │   └── BasemapSwitcher
        ├── StalenessBanner "Last heard from Mike 2h 14m ago"
        ├── EventCard       one event, previous/next, swipe; owner buttons and status line
        │   └── VoiceNoteBody, VideoBody    player, caption, transcript
        │       └── MediaPlayer
        ├── TimelineScrubber    event dots, true-time strip, clock readouts
        ├── LivePill        "LIVE · following" or "Jump to live"
        ├── FooterPrompts   AI prompts, MCP command, trip list
        └── the owner dialogs, one on the screen, or a delete over an edit:
            ├── InsertComposer      owner's backdated note
            ├── EditEventDialog     a note, caption, summary or trip name; a time and place
            │   └── PlacePicker         a small map with a fixed pin, and coordinate fields
            └── DeleteEventDialog   "Delete this photo?", from the card or the edit dialog
```

`OwnerGear`, `GearTripActions`, `TripAdminActions` and `InsertComposer` are in `components/OwnerMode.tsx`, `EditEventDialog` and `DeleteEventDialog` in `components/OwnerEdit.tsx`, and `StrayOwnerActions`, `StrayDialogs` and `StrayEditDialog` in `components/StrayOwner.tsx`; `PlacePicker` is in `components/PlacePicker.tsx`; `StalenessBanner` and `LivePill` are in `components/LiveStatus.tsx`; `VoiceNoteBody`, `VideoBody` and `MediaPlayer` are in `components/MediaPlayer.tsx`. The other components have a file each. `ConfirmDialog` is built on `Dialog`, the shell for [modal dialogs](#dialogs), as are the owner dialogs.

## Settings from the address

`readConfig` in [config.ts](config.ts) reads the page's address. Two of its settings decide where the page sends requests, so it keeps them on known origins:

| Setting | Read from | Kept to |
|---|---|---|
| `tripPath`, the folder of the trip's files | `?trip=`, else a `/trips/<id>/` address | A folder on the page's origin. `sanitizeTripPath` gives `fixtures/sf-archived` for any other value. |
| `apiBase`, the API of owner mode | `?api=`, else `VITE_API_BASE`, else `DEFAULT_API_BASE` in a production build | In a production build, a path on the page's origin or an address on the origin of the build's own API. `apiBaseOf` gives an empty base for any other value. |

Both resolve a relative value with the URL parser on a placeholder origin (`pathOnPageOrigin`). The parser reads `\` as `/`, drops tabs and line breaks and applies dot segments, so a value that looks like a path can name another host.

## When a trip page fails to load

After Unpublish a trip's files leave the site, and its page shows the load error. `App` renders the error inside `TripLoadError` when the path names a trip (`tripIdFromPath` in [lib/republish.ts](lib/republish.ts)), and passes it `reload`, which loads the trip and resolves to a function that replaces the screen with `Viewer`. That function also sets the text of a visually hidden live region (`trip-announcer`) that `App` renders first on both screens, so the same element announces the trip.

1. A token stored and an API base set: `TripLoadError` renders `TripAdminActions`, which is also in `components/OwnerMode.tsx`, with `offerUnpublish={false}`. It asks `requestTrip` ([lib/owner.ts](lib/owner.ts)) for `GET /v1/trips/<id>` and passes on the trip's name and dates, `ended` (`tripHasEnded`), and the text of the question that Re-publish always asks here (`confirmPublish={true}`), which `publishBody` words for the answer, or for no answer yet.
2. `TripAdminActions` hands each request to `onRequest` and shows no note of its own. `TripLoadError` shows why one failed in its status line until the next request, or until the wait from an earlier accepted Re-publish ends.
3. Once the API accepts a Re-publish, `TripLoadError` calls `reload` at each time in `REPUBLISH_LOOK_TIMES_MS`, counted from the acceptance, until one call succeeds. A call that has not answered does not hold back the next. The status line (`role="status"`) says what is happening. A trip found while a confirmation is open or its request runs (`onAsking`) shows after that, as the screen holds the confirmation and says how the request went. The function from `reload` takes why a delete failed, for the status line of `Viewer` (`initialStatus`).
4. When the last call fails, or has not answered by `REPUBLISH_GIVE_UP_MS`, the screen shows Try again, which starts the looks over without a request. An accepted Re-publish starts them over too.

A delete accepted from `TripAdminActions` (`onDeleted`) ends the wait and hides the owner text and the status line, and a call that was out can no longer show the trip; `TripAdminActions` shows its own line with a link to the homepage. Signing out in the gear, or showing the trip, unmounts the part that waits, and its timers stop.

A 410 from `requestTrip` or to a Re-publish (`onGone`) ends the wait too. A line that the trip was deleted and a link to the homepage (`DeletedTripNote`) then replace `TripAdminActions` and everything around it, once an open question closes. The link takes focus when a button had it, or a question over one did.

`App` passes the line that suggests a reload as `hint`, apart from the error. `TripLoadError` leaves it out after a delete and after a 410 (`onTripDeleted`), and shows it again when the owner signs out.

## The owner's trip list on the homepage

`AtlasView` keeps the owner token, as `Viewer` does. With a token and an API base it renders `OwnerTripList` ([components/OwnerTripList.tsx](components/OwnerTripList.tsx)) between the map and the side panel, keyed by the token, so a new token starts a new list.

1. `OwnerTripList` asks `requestTrips` ([lib/owner.ts](lib/owner.ts)) for `GET /v1/trips` when it mounts. It asks again every `OWNER_LIST_POLL_MS` while `poll` is set, which `AtlasView` does while a trip on the atlas is live, and while an accepted Re-publish waits for the next answer.
2. It renders nothing while the first request is out, when the first request fails, and until an answer lists a withheld trip. A later failure keeps the list on screen. An `OwnerRequestError` with status 401 or 403 replaces the list with its message, and the list stops asking.
3. Each row renders `TripAdminActions` with `offerUnpublish={false}`, an `onRequest` handler, as `TripLoadError` does, and `describedBy` set to the id of the trip's name, so each Re-publish and Delete… is described by its trip. `tripDates` puts the dates that the row shows (`formatTripDates`) in the confirmations, since trips can share a name. `confirmPublish` is `true`, `publishBody(trip)` in `lib/owner.ts` gives the question's text, and `ended` is set for a hidden trip that has ended, which gets Delete…. The row's status line (`role="status"`) shows the outcome: an accepted Re-publish until the next answer to the list, and a Re-publish or a delete that failed until the trip's next request.
4. The section's own status line, under the heading, names the trips that the newest answer lists with `withheld: null` and the one before withheld. It also says a failure whose row has left, with the trip's name (`failureOf`). Once a withheld trip has been listed, the section stays when the list empties, and says so.
5. An answer that arrives while a row's confirmation is open or its request runs (`onAsking`) waits until both are over: the row holds the confirmation, and says how the request went.
6. When an answer removes the row that holds focus, the browser leaves focus on `<body>`, and the list moves it to its heading (`tabIndex={-1}`). Focus outside the list stays where it is.
7. A delete accepted from a row (`onDeleted`) drops the row at once and gives the trip's name and dates in the section's status line, and the list leaves the trip out of every later answer. An answer that waited for the confirmation is dropped. Focus that was in the confirmation or on its button moves to the heading. A 410 to a row's Re-publish (`onGone`) does the same.

In `styles.css` the list takes the `owner` area of the atlas grid, under the map. Below 900 px the cells stack in page order: the map, the list, the side panel.

## A stray's popup on the homepage

`AtlasMap` in [components/AtlasView.tsx](components/AtlasView.tsx) opens a stray's popup from its marker and from its row in the list, and keeps all of it in the map (`sizePopup` and `easeToPopup`).

| Behavior | Detail |
|---|---|
| Place | Above its stray. The map eases once to put the stray as far below the center as the popup needs, and leaves the top 44 px (`POPUP_TOP`) to the basemap menu. A map that shows most of the world also zooms in, until there is enough of the world above and below the stray (`zoomWithRoomAbove` and `zoomWithRoomBelow` in [lib/place.ts](lib/place.ts)). |
| Height | At most what the map has room for, which `sizePopup` hands to `styles.css` as `--popup-room`. A tall photo or video shrinks first, down to 6 rem, and a photo lower than that keeps its own height. Then the capture (`.atlas-popup-capture`) scrolls, and the owner's buttons stay in view below it. While it scrolls it has a tab stop, since Safari gives a scrolling element none. Screen readers name it after the stray's type. |
| Later changes | It fits again when a `ResizeObserver` sees the popup or the owner's part of it change size, as when the buttons arrive or a line appears under them, when its thumbnail has loaded, and after an edit of its text. When its height changes, the map eases to it again at the reader's zoom, unless the reader has dragged the map. A pinch counts as a zoom. When the map changes size, the popup's height follows, and the map eases to it again unless the reader has moved or zoomed the map. |
| What it lies over | The basemap menu, the zoom buttons and the trip card (`z-index`) |
| Opened from the list | The page scrolls the map into view, which on a phone lies above the list. |
| Focus | Moves to the popup's close button. When the popup closes with the focus in it, the focus goes back to the row or the marker that opened it, or to the list's heading when both have left with the stray. |

## Owner changes to strays on the homepage

With a token and an API base, `AtlasView` renders `StrayOwnerActions` ([components/StrayOwner.tsx](components/StrayOwner.tsx)) under each stray's row, and in the popup of the stray whose popup is open.

1. `strayPopupContent` ends the popup with an empty `.atlas-popup-owner` element. `AtlasMap` reports the open popup's stray and that element through `onPopup`, and `AtlasView` renders the stray's buttons into it with a portal.
2. Edit asks `requestEvent` ([lib/owner.ts](lib/owner.ts)) for `GET /v1/events/<id>` and opens `StrayEditDialog` on the answer's text, unless focus has moved to a control outside the stray's buttons. Delete opens `DeleteEventDialog` with `tripId={null}`. `StrayDialogs` draws both for the whole page, from the list that [hooks/useOwnerDialogs.ts](hooks/useOwnerDialogs.ts) keeps, so a request outlasts the popup it was sent from. While its dialog is closed, the line under the "Stray captures" heading says how it goes (`linesOf`), and the stray's buttons have the same next to them without the name.
3. `AtlasView` keeps the accepted changes (`recordStrayChange`) and renders `applyStrayChanges` from [lib/strayChanges.ts](lib/strayChanges.ts) over the fetched atlas, for the list, the count, the markers and the popup. An edit changes the open popup's text in place (`refreshStrayPopup`), which keeps its player and its buttons, and a delete closes it. A delete also hides the bot's reply to the stray, and settles when the atlas has neither (`leavesWith` in [lib/ownerChanges.ts](lib/ownerChanges.ts), shared with the trip page).
4. Each poll of the atlas, unless a newer one has answered before it, drops the changes it shows, and those it has not shown within `OVERLAY_TTL_MS` (`settleStrayChanges`). The page keeps the second kind aside until an atlas shows them, or another text than `from`, and the line under the "Stray captures" heading says how many there are (`strayCatchUpStatus`). A row's "Saved" line goes with the change (`editPending`).
5. After a delete, focus moves to the "Stray captures" heading (`tabIndex={-1}`) when it was left on `<body>`, and the line under the heading names the stray and says it is deleted, in place of the count of missing changes until one more change expires. An edit gets a line there too when its dialog was closed or its row has left. When the dialog was on the screen, the page scrolls until the heading and the line are in view, above the Blog tab's tab bar (`scrollIntoSight` in [lib/viewport.ts](lib/viewport.ts)). An atlas can leave a stray out for a while, and the button that opened its dialog leaves with it. The heading then takes the focus when the dialog closes, also while its request runs, and the page scrolls to it only while the stray is out. The heading also takes the focus when an atlas takes away the row, the marker or the popup that has it (`keepFocus`). The "Trips" heading does the same for the trips above and for the trip's card on the map.

## Owner changes on a trip page

`Viewer` keeps two things: `data`, the last `data.json` it fetched, and `changes`, the owner's edits, moves, deletes and inserted notes that the API has accepted. It renders `applyChanges(data, changes)` from [lib/ownerChanges.ts](lib/ownerChanges.ts), so a change shows as soon as the API answers.

1. A button on the card calls `onOwnerAction`, and `Viewer` opens the matching dialog. Dialogs find their event by id. A fetch that moves the event while a dialog is open leaves the dialog on the same event, and one that removes it makes the dialog say the event is no longer on the page, unless its request was sent (`gone`). That sentence takes the focus, so a key meant for the form closes nothing. When a delete was asked in the edit dialog, the question over it says so, and the edit dialog closes with the question. When a later fetch has the event again, the dialogs go on with what the owner entered. The button that opened them left with the event, so the card takes the focus when they close, also while their request runs.
2. The dialog sends the event with `postEvent` ([lib/owner.ts](lib/owner.ts)) and reports the accepted changes: one for an insert or a delete, and one per changed field (`text`, `time`, `place`) for an edit, all with the same `acceptedAt`. `Viewer` adds them with `recordChange` and sets the status line. After an insert it selects the new note, and a moved event stays selected at its new index, as every `commit` keeps the selected event, or selects the next one still in the list when it is gone; after a delete or an insert it moves focus to the card; after a place change the map eases to the place if it is off screen. When the dialog was closed before the answer, the selection, the map, the scroll position and the focus stay. The focus of a control that leaves the page, such as a button of the card, a marker or **Jump to live**, moves to the card, also when a fetch takes the control away.
3. [hooks/useRefetchSchedule.ts](hooks/useRefetchSchedule.ts) fetches `data.json` at each of `REFETCH_DELAYS_MS` after the newest change, after a Re-publish from the gear, and after a request that failed and can have gone through (`unansweredAt` in `useOwnerDialogs`). `AtlasView` uses it for the last of these, to fetch the atlas. Every fetch, from the schedule or the live poll, replaces `data` and runs `settle`, which drops the changes the file shows and expires those it has not shown within `OVERLAY_TTL_MS`. `Viewer` keeps the expired ones aside (`unshown`) and looks for them in each later file; `unshownStatus` counts them in the status line when no newer change has a line there. A fetch that started earlier than the last one applied is ignored when it answers.

[hooks/useOwnerDialogs.ts](hooks/useOwnerDialogs.ts) keeps the dialogs, one for each button of an event or a gap. A dialog closed while its request runs stays mounted off the screen, and after a failure until the owner has gone back to it, so it holds what they typed and the envelope for a retry. A failed one closes by itself once the page shows what it sent, since only the answer was lost (`arrived` in [hooks/useDialogRequest.ts](hooks/useDialogRequest.ts)). The homepage shows the first 200 characters of a stray, so an edit that leaves those as they were stays failed. `Viewer` finds the insert of a gap by the time of its note (`goesBetween` in [lib/owner.ts](lib/owner.ts)), as the events beside the gap can change meanwhile. `linesOf` gives the card's status line what these dialogs' requests are doing.

`OwnerGear` renders `GearTripActions` for the trip, and keeps it mounted while its panel is closed:

- It asks `requestTrip` when the panel opens. The answer gives `TripAdminActions` its `ended` and `publishBody`.
- Its `confirmPublish` is a check that each press on Re-publish waits for. The check asks `requestTrip` again and resolves to `publish` when `withheld` is null, `ask` for a trip that friends do not see or no answer within `CHECK_WAIT_MS`, and `gone` after a 410. `requestTrip` takes an answer whose `withheld` is missing or unknown to the site for no answer.
- After a 410 from any of the trip's requests (`saysTripDeleted`), `DeletedTripNote` replaces `TripAdminActions` once no question is open.
- What the actions have to say while the panel is closed goes to `OwnerGear` (`onStatus`): which request runs, and how the last one went. The gear marks its button and describes it with the text. `Viewer` gets the text too (`onTripStatus`), and the card's status line, which can be off the screen, shows it above the lines on the events.

When `OwnerGear` reports that the trip is deleted (`onTripDeleted`), after a delete from the panel or a 410, `Viewer` keeps rendering `applyChanges(data, changes)`, closes the dialogs, renders the card without owner mode, stops the refetches and the live poll, and ignores a fetch and an owner request that are still out.

A delete hides the event and the bot's reply to it, and settles when the file has neither. A text, time or place change carries `from`, what the file showed when the change was sent, and `superseded`, the values of the changes it replaced before the file showed them, which `recordChange` fills in. A text or time change settles when the file has the same text or instant. Once `OVERLAY_TTL_MS` is up it also settles when the file has a value other than `from` and `superseded` (`valueShown`): a newer edit made on the phone replaced it. Before that, such a value can be an older edit on its way through.

On the page, an event with a place change has no `coordsFrom`: a new place is its own. `settle` reads the file's place of the event:

| The file shows | Before `OVERLAY_TTL_MS` | Once `OVERLAY_TTL_MS` is up |
|---|---|---|
| A place marked `coordsFrom: "route"`, wherever it is | Settled for a removal, pending for a pick | Settled for a removal. For a pick, settled when the event had a place of its own, which a newer edit removed, and expired otherwise (`lent`, or `from` is null): the event has no place of its own yet. |
| The pick, within 0.00001° | Settled | Settled |
| `from` | Pending | In `unmoved`: the change has not reached the file, or a privacy zone kept the place, or the file is from before `coordsFrom` and the route lends the event the same point after a removal |
| A superseded pick | Pending | In `unmoved` for a pick. Expired for a removal, since the superseded pick is the event's own place. |
| Another place | Settled, and in `elsewhere` for a pick, since the privacy-zone scrub publishes a pick inside a mask zone as its decoy and one inside a drop zone as no place, and a newer edit can move the event. Pending when the change superseded another, whose pick the place can stand for. | Settled, and in `elsewhere` for a pick |

`unshownStatus` says why for `unmoved`, and `catchUpStatus` for `elsewhere`. The line for `unmoved` points to Re-publish as the one for `expired` does, since `data.json` does not tell a change that has not reached it from one that left the place as it was.

### Time and place in the edit dialog

`EditEventDialog` in `components/OwnerEdit.tsx` adds the Time field and the Place section when `canMove(type)` holds.

| Part | Code |
|---|---|
| The time field's value, and the time it gives the event | `toLocalInputValue` and `pickedTime` in [lib/tripTime.ts](lib/tripTime.ts), at `trip.tzOffsetMin`, or in the browser's zone when the page has none (`null`) |
| A value without seconds | `pickerSetsSeconds` in `lib/tripTime.ts` tells WebKit on iOS, whose picker sets whole minutes, from the other browsers by a CSS property. There the event keeps its own seconds; elsewhere the value names :00. |
| The note under the field | `zoneLabel` and `readerTime` in `lib/tripTime.ts` |
| Times the API refuses | `timeProblem` in `lib/tripTime.ts`: before the trip's start, after its end, or in the future |
| The map and the coordinate fields | [components/PlacePicker.tsx](components/PlacePicker.tsx). Its map is a second MapLibre map, removed when the dialog closes. It opens on the trip map's style, which `MapView` reports to `Viewer` with `onStyleChange` after a basemap switch. Its credit starts folded to MapLibre's button, as the map behind the dialog has shown the same one. Only the owner's own moves, which carry an `originalEvent`, change the place. A zoom keeps it, and so does the picker's own `jumpTo`. |
| The hint "Use two fingers to move the map" | [lib/touchHint.ts](lib/touchHint.ts) sets `data-hint` on the map's element, and `styles.css` draws it over MapLibre's own hint. It appears for a one-finger drag 200 ms after the finger lands, stays away from a second finger that lands sooner and from a tap, however long the finger rests, and goes at once when a second finger lands later. |
| Remove place, or the line that the event follows the route | `canRemove` and `lent` of `PlacePicker`, from `canClearPlace(type)` and the event's `coordsFrom` when the dialog opened |
| Where the picker opens, typed and pasted coordinates, rounding, comparing places | [lib/place.ts](lib/place.ts) |
| The request | `buildEditEnvelope` in `lib/owner.ts` leaves out the keys of fields that stay, and sends `text: null` when the text stays |

The text, time and place each compare with the value the dialog opened with, so Save sends no field the owner has not touched, also when a fetch has changed the event since. Browser tests reach the picker's map through `window.__wosPicker`.

The map follows the list it is given: [lib/markerDiff.ts](lib/markerDiff.ts) turns a new list into marker adds, moves, relabels and removes, and the route and stays sources take each new `data`.

## How the map, card and timeline stay linked

The index of the selected event is the only selection state. [lib/brushLink.ts](lib/brushLink.ts) is a reducer that owns it, along with whether the viewer is following a live trip.

1. Marker clicks, the card, the timeline, the keyboard and `#e=` links call `nav(index, source)`. A live poll calls `sync`. Playing a voice note or video, or opening an owner dialog from the card, calls `hold`, which stops following a live trip so that new events do not replace the card that is playing or being edited.
2. [hooks/useBrushLink.ts](hooks/useBrushLink.ts) runs the reducer. When the selected event changes, it updates the URL, pans the map if the event is off screen, and preloads the neighboring photos. It starts to listen for keys in a layout effect, before the browser draws the page. An ordinary effect would wait until the map is built, up to 135 ms after the page shows.
3. `Viewer` passes the new index to the map, card and timeline.

The hook reaches the map through the two-method interface in [lib/mapPort.ts](lib/mapPort.ts), so tests run without WebGL.

## Dialogs

The page draws its own dialogs. The iPhone app's Blog tab answers the browser's `alert`, `confirm` and `prompt` without showing them, so the site calls none of them.

| Component | Use |
|---|---|
| [components/Dialog.tsx](components/Dialog.tsx) | The shell of a modal: a backdrop and a titled panel. Give it a `role` (`dialog` or `alertdialog`), a `title` and the content. |
| [components/ConfirmDialog.tsx](components/ConfirmDialog.tsx) | A confirmation on that shell: one paragraph, a confirm button and Cancel, which has focus on open. `subject` adds a line under the title that says which item it is about, such as a note's first words and time (`eventName` in `lib/ownerRules.ts`). The confirm button takes a press that starts `CONFIRM_DELAY_MS` (half a second) or more after the dialog opens, as the second press of a double-click on the opener can land on it. An earlier press starts the delay again. The delay runs in steps of 50 ms (`DELAY_STEP_MS`), so a stretch in which the page is busy passes one step, and a press that waited for the page comes too early. The repeats of a held Enter or Space press neither button. `onConfirm` returns a promise; the dialog shows a busy label while it is pending, with Close in the place of Cancel, and the error if it rejects. |
| [hooks/useDialogRequest.ts](hooks/useDialogRequest.ts) | The request behind a dialog's main button, for `ConfirmDialog` and the owner's forms. `send` runs one request at a time and calls `onClose` when it succeeds; `busy` and `error` say how it goes. A dialog that is closed while the request runs calls `onLeave`, and `onFail` if the request then fails. The optional `onUnanswered` says that a failed request can have gone through. |
| [hooks/useOwnerDialogs.ts](hooks/useOwnerDialogs.ts) | The dialogs of a page that has several, such as one for each event. `hostOf` gives a dialog its `DialogHost` props, and `linesOf` says what the requests of the closed ones are doing. |

What the shell does:

| Behavior | Detail |
|---|---|
| Semantics | The `role` it is given, `aria-modal="true"`, and `aria-labelledby` pointing at the heading it renders from `title` |
| Focus | Moves to `initialFocus`, or the first control, on open. Returns to the element that had focus when the dialog closes. A dialog that shows in the update that closes or hides another takes its place, and returns the focus to the other's opener. |
| Tab | Tab and Shift+Tab, with or without Option, move to the next or previous control and wrap at the ends. The shell moves focus on every press, since Safari's own Tab skips buttons and links. [lib/focusTrap.ts](lib/focusTrap.ts) has the rules. |
| Escape | Calls `onClose`, also while `busy` is set |
| Off the screen | `hidden` takes the dialog off the page and keeps its content mounted. It lets go of the focus, the keys, the page and `aria-modal` until it shows again. |
| Behind the dialog | Every other child of `<body>` is `inert` while the dialog is open: the page, and a dialog that opened this one. Nothing there takes focus or a tap, or shows to a screen reader. The arrows above the iPhone's keyboard move focus without a key press, so the Tab handler alone would let them reach the page. |
| A dialog over a dialog | A dialog can open another, such as a confirmation over a form. Tab and Escape act on the one that opened last, which is drawn on top. One that comes back on the screen counts as opened again. |
| A request in flight | While `busy` disables the focused control, focus waits on the panel, then returns to the control |
| Placement | A child of `<body>`, through a portal. Submit and touch events stop at the backdrop, so a form or a swipe area around the component that renders the dialog does not see them. |
| Scrolling behind | The page does not scroll while any dialog is open (`overflow: hidden` on `<html>`). A scrollbar that takes up width keeps its space, so the page does not shift sideways. `overscroll-behavior: none` on `<html>` stops the bounce that WebKit allows on a pinch-zoomed page, so a pull at the top cannot reach the Blog tab's pull-to-refresh. The first dialog to open sets these, and the last to close puts back the page's own values. |
| Size | The backdrop covers the visual viewport, which the phone keyboard and pinch zoom make smaller than the window. Its size is capped at the window's, so it shrinks as soon as the window does. The panel is at most that height less 2 rem and scrolls inside, so its buttons stay above the keyboard. The Blog tab's tab bar floats over the end of the web view, and the panel ends above it: the bar's height is the visual viewport's less the root's `clientHeight` (`coveredHeight` in [lib/viewport.ts](lib/viewport.ts)). Buttons are at least 44 px high below 900 px and on touch screens of any width. |
| Keyboard over a field | When the viewport gets shorter, the field in use scrolls back into view. A pinch zoom scrolls nothing. |

To add a dialog:

- Render it while it is open, and unmount it to close.
- Give one that sends a request with `useDialogRequest` the `DialogHost` callbacks. On `onLeave` the component that renders it sets `hidden` and says what is running, on `onFail` it says why the request failed, and on `onClose` it unmounts the dialog. On `onUnanswered` it fetches the page's file again, which shows whether the request went through.
- When its request takes the buttons of an item off the page, ask `focusHolder` ([lib/focusTrap.ts](lib/focusTrap.ts)) before the update what has the focus, and move it afterwards if nothing has it. Pass `preventScroll` when the dialog was closed: the owner can have scrolled on.
- Render it where no React ancestor acts on clicks or key presses from inside it. React passes a dialog's events to the ancestors of the component that renders it, wherever the dialog sits in the page, and the backdrop stops only submit and touch events. `TripAdminActions` is a sibling of the token form for that reason, and `Viewer` renders the owner dialogs after the footer, outside the card's swipe area.
- Have the button that opens it call `focus()` on itself first. Safari does not focus a button on click, and the shell returns focus to whatever had it.

The card navigation keys do nothing while the page holds an element with `aria-modal="true"`, wherever focus is.

## Voice notes and videos

An event with a playable file has `media` ([types.ts](types.ts)); `resolveTripAssets` and `readMedia` in [lib/media.ts](lib/media.ts) drop a malformed one. A card without `media` has no player: a voice note shows its caption and any transcript, and a video its poster and caption.

| Piece | Where |
|---|---|
| `<audio>` or `<video>` with native controls, its label and `preload` | `MediaPlayer` in [components/MediaPlayer.tsx](components/MediaPlayer.tsx), with `playerSource` and `mediaLabel` in `lib/media.ts` |
| Card body: player, caption and transcript | `VoiceNoteBody` and `VideoBody` in the same file |
| Length in the type badge, swipes that start on a player | `components/EventCard.tsx` |
| Arrow keys, Home and End inside a player | Left to the player by the key handler in [hooks/useBrushLink.ts](hooks/useBrushLink.ts) |
| Stray players in the list and the popup | `components/AtlasView.tsx`. The popup is built through the DOM, so `strayPlayer` sets the same attributes as `MediaPlayer`. |

`preload` decides how much of the file loads before the visitor presses play:

| Player | `preload` |
|---|---|
| Voice note | `metadata`, so the player shows the length |
| Video with a poster | `none`; the poster shows until it plays |
| Video without a poster | `metadata`, with `#t=0.001` added to the address so the browser draws the first frame |
| Atlas stray list | `none`, since the list can hold many |

## Where to make a change

| To change | Edit |
|---|---|
| Layout, spacing, type, colors | `styles.css` |
| Event colors and labels | `lib/colors.ts`. `styles.css` repeats the colors as variables, so update both. |
| Event card contents per type | `CardBody` in `components/EventCard.tsx`; voice notes and videos in `components/MediaPlayer.tsx` |
| Route and stay drawing | `addTripLayers` in `components/MapView.tsx`, `addAtlasLayers` in `components/AtlasView.tsx` |
| Map styles on offer | `OPENFREEMAP_STYLES` in `config.ts` and `BASEMAPS` in `lib/basemap.ts`. A style on a new host also needs the host in `securityHeaders.ts`. |
| Hosts the page may load from or send to, and the other security headers | `DIRECTIVES` and `SECURITY_HEADERS` in `securityHeaders.ts`; [../README.md](../README.md#content-security-policy) has the steps |
| URL parameters and defaults | `config.ts` |
| AI prompts in the footer | `PROMPTS` in `components/FooterPrompts.tsx` |
| Dialog behavior and look | `components/Dialog.tsx`, and the dialogs section of `styles.css` |
| Unpublish, Delete trip and Publish now confirmation texts, and which trips may be deleted | `TripAdminActions` in `components/OwnerMode.tsx`; `publishBody`, for what publishing does, and `tripHasEnded` in `lib/owner.ts` |
| What a trip's buttons and the page say while a request runs | `TRIP_ACTIONS` in `components/OwnerMode.tsx` |
| Which cards the owner can edit, move or delete, and the button labels | `lib/ownerRules.ts`, which mirrors `services/shared/src/revisions.ts`; its test compares the two |
| Edit and delete dialog texts | `components/OwnerEdit.tsx` |
| The place picker's map, pin and coordinate fields | `components/PlacePicker.tsx`, and its section of `styles.css` |
| Status line texts, and how long the page waits for the public file | `lib/ownerChanges.ts` |
| The gear panel, the trip's buttons and questions, and how long Re-publish waits for its check | `components/OwnerMode.tsx` |
| Error screen of a trip page, and its owner text | `components/TripLoadError.tsx` |
| The homepage's list of hidden and held trips, its texts, and how often it asks the API | `components/OwnerTripList.tsx` |
| Edit and Delete for strays, and their texts | `components/StrayOwner.tsx` |
| How long the page waits for a re-published trip | `REPUBLISH_LOOK_TIMES_MS` and `REPUBLISH_GIVE_UP_MS` in `lib/republish.ts` |

`styles.css` is the only stylesheet. Its variables are at the top, followed by one commented section per area of the page. One rule near the top breaks a long word in each text that a person wrote or a server sent. A new text of that kind needs its class in the rule and a check in `e2e/long-words.spec.ts`. The layout switches to a single column below 900 px.

## Libraries

Everything in `lib/` is plain TypeScript with no React. Most files have a unit test beside them.

| File | Contents |
|---|---|
| `atlas.ts` | Loads and parses `atlas/data.json`; map bounds, trip links, the homepage's address and route colors |
| `basemap.ts` | Map styles, the OpenStreetMap fallback, route bounds |
| `brushLink.ts` | Selection and live-follow rules |
| `colors.ts` | Event colors and labels |
| `focusTrap.ts` | The controls Tab stops on inside a dialog, where each Tab press moves focus, and what has it before and after an update |
| `format.ts` | Dates, times, lengths, and the first words of a text |
| `liveFeed.ts` | Finds the selected event again, or the next one still there, after a fetch or an owner change replaces the list |
| `maplibre.ts` | MapLibre for the components, with its stylesheet loaded and the URL of its worker file set. MapLibre 6 needs that URL before it builds a map, so components import MapLibre from here rather than from `maplibre-gl`. |
| `mapPort.ts` | Interface between the selection hook and the map |
| `markerDiff.ts` | The marker adds, moves, relabels and removes that take the map to a new event list |
| `media.ts` | Resolves the photo, poster and recording paths in a trip's `data.json` against the trip's folder; reads `media` and `transcript`; the players' source, `preload` and label |
| `owner.ts` | Owner requests: insert, edit (text, time, place), delete, trip delete, publish, unpublish, the trip list, one trip, and one event's whole text. A refused request throws `OwnerRequestError`, which carries the status; `saysTripDeleted` reads a 410, and `failureOf` adds to the message what the action was about. Also which trips may be deleted, and what the question before Re-publish says. |
| `ownerChanges.ts` | The owner's accepted changes drawn over the fetched trip, when they settle or expire, and the status line texts |
| `ownerRules.ts` | Which cards the owner can edit, move or delete, the button labels, and an event's name in a question or status line |
| `place.ts` | Coordinates typed or pasted into the place picker, rounding to six decimals, comparing places, where the picker opens, and the zoom that has room for a popup above a place |
| `pointer.ts` | Mouse or touch, so a tap on a trip opens it directly |
| `republish.ts` | The trip a `trips/<id>` path names, and when the page looks for a re-published trip |
| `staleness.ts` | Whether a trip still counts as live, and the banner text |
| `strayChanges.ts` | The owner's accepted edits and deletes of strays drawn over the fetched atlas, and when an atlas shows them |
| `timeline.ts` | Timeline layout, hit testing and clock formats |
| `touchHint.ts` | When the place map's hint on two fingers shows |
| `tripIndex.ts` | Loads the footer's trip list |
| `tripTime.ts` | The edit dialog's time field: wall-clock values at a UTC offset or in the browser's zone, whether the browser's picker sets seconds, the zone note, and the times the API refuses |
| `viewport.ts` | The height that the app's tab bar covers, and scrolling to elements above it |

`types.ts` has the shapes of `data.json` and `live.json`. To show a new event type, add it to `EvType` there; the compiler then points to the missing entries in `lib/colors.ts` and `lib/ownerRules.ts`.
