# Viewer source

`main.tsx` renders `App` in `App.tsx`. `App` shows `AtlasView` when the URL names no trip, and `Viewer` (same file) when it does. When a trip's `data.json` fails to load on a `trips/<id>` path, `App` shows `TripLoadError`, the error screen with owner mode.

```text
main.tsx
└── App                     settings, page choice, first fetch
    ├── TripLoadError       a trip page that failed to load: the error, the wait after Re-publish
    │   ├── OwnerGear           token entry
    │   └── TripAdminActions    Re-publish alone
    ├── AtlasView           homepage: world map, trip list, strays
    │   ├── BasemapSwitcher
    │   └── MediaPlayer     a stray voice note's or video's player
    └── Viewer              trip page: live polling, owner token, selected event
        ├── HeaderIntro     name, dates, stats, summary
        │   └── OwnerGear       token entry, re-publish, unpublish
        │       └── ConfirmDialog   "Unpublish this trip?"
        ├── MapView         route, stays, event markers
        │   └── BasemapSwitcher
        ├── StalenessBanner "Last heard from Mike 2h 14m ago"
        ├── EventCard       one event, previous/next, swipe
        │   ├── VoiceNoteBody, VideoBody    player, caption, transcript
        │   │   └── MediaPlayer
        │   └── InsertComposer  owner's backdated note
        ├── TimelineScrubber    event dots, true-time strip, clock readouts
        ├── LivePill        "LIVE · following" or "Jump to live"
        └── FooterPrompts   AI prompts, MCP command, trip list
```

`OwnerGear` and `InsertComposer` are in `components/OwnerMode.tsx`; `StalenessBanner` and `LivePill` are in `components/LiveStatus.tsx`; `VoiceNoteBody`, `VideoBody` and `MediaPlayer` are in `components/MediaPlayer.tsx`. The other components have a file each. `ConfirmDialog` is built on `Dialog`, the shell for [modal dialogs](#dialogs).

## When a trip page fails to load

After Unpublish a trip's files leave the site, and its page shows the load error. `App` renders the error inside `TripLoadError` when the path names a trip (`tripIdFromPath` in [lib/republish.ts](lib/republish.ts)), and passes it `reload`, which loads the trip and replaces the screen with `Viewer`. `reload` also sets the text of a visually hidden live region (`trip-announcer`) that `App` renders first on both screens, so the same element announces the trip.

1. A token stored and an API base set: `TripLoadError` renders `TripAdminActions`, which is also in `components/OwnerMode.tsx`, with `offerUnpublish={false}`.
2. `TripAdminActions` hands each Re-publish request to `onPublish` and shows no note of its own. `TripLoadError` shows a refusal in its status line until the next press, or until the wait from an earlier accepted Re-publish ends.
3. Once the API accepts a Re-publish, `TripLoadError` calls `reload` at each time in `REPUBLISH_LOOK_TIMES_MS`, counted from the acceptance, until one call succeeds. A call that has not answered does not hold back the next. The status line (`role="status"`) says what is happening.
4. When the last call fails, or has not answered by `REPUBLISH_GIVE_UP_MS`, the screen shows Try again, which starts the looks over without a request. An accepted Re-publish starts them over too.

Signing out in the gear, or a successful `reload`, unmounts the part that waits, and its timers stop.

## How the map, card and timeline stay linked

The index of the selected event is the only selection state. [lib/brushLink.ts](lib/brushLink.ts) is a reducer that owns it, along with whether the viewer is following a live trip.

1. Marker clicks, the card, the timeline, the keyboard and `#e=` links call `nav(index, source)`. A live poll calls `sync`. Playing a voice note or video calls `hold`, which stops following a live trip so that new events do not replace the card that is playing.
2. [hooks/useBrushLink.ts](hooks/useBrushLink.ts) runs the reducer. When the selected event changes, it updates the URL, pans the map if the event is off screen, and preloads the neighboring photos.
3. `Viewer` passes the new index to the map, card and timeline.

The hook reaches the map through the two-method interface in [lib/mapPort.ts](lib/mapPort.ts), so tests run without WebGL.

## Dialogs

The page draws its own dialogs. The iPhone app's Blog tab answers the browser's `alert`, `confirm` and `prompt` without showing them, so the site calls none of them.

| Component | Use |
|---|---|
| [components/Dialog.tsx](components/Dialog.tsx) | The shell of a modal: a backdrop and a titled panel. Give it a `role` (`dialog` or `alertdialog`), a `title` and the content. |
| [components/ConfirmDialog.tsx](components/ConfirmDialog.tsx) | A confirmation on that shell: one paragraph, a confirm button and Cancel. `onConfirm` returns a promise; the dialog shows a busy label while it is pending and the error if it rejects. |

What the shell does:

| Behavior | Detail |
|---|---|
| Semantics | The `role` it is given, `aria-modal="true"`, and `aria-labelledby` pointing at the heading it renders from `title` |
| Focus | Moves to `initialFocus`, or the first control, on open. Returns to the element that had focus when the dialog closes. |
| Tab | Tab and Shift+Tab, with or without Option, move to the next or previous control and wrap at the ends. The shell moves focus on every press, since Safari's own Tab skips buttons and links. [lib/focusTrap.ts](lib/focusTrap.ts) has the rules. |
| Escape | Calls `onClose`, unless `busy` is set |
| A request in flight | While `busy` disables the focused control, focus waits on the panel, then returns to the control |
| Placement | A child of `<body>`, through a portal. Submit and touch events stop at the backdrop, so a form or a swipe area around the component that renders the dialog does not see them. |
| Page behind | Does not scroll while the dialog is open (`overflow: hidden` on `<html>`). A scrollbar that takes up width keeps its space, so the page does not shift sideways. |
| Size | At most the viewport height less 2 rem, scrolling inside. Buttons are at least 44 px high below 900 px and on touch screens of any width. |

To add a dialog:

- Render it while it is open, and unmount it to close.
- Render it where no React ancestor acts on clicks or key presses from inside it. React passes a dialog's events to the ancestors of the component that renders it, wherever the dialog sits in the page, and the backdrop stops only submit and touch events. `TripAdminActions` is a sibling of the token form for that reason.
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
| Map styles on offer | `OPENFREEMAP_STYLES` in `config.ts` and `BASEMAPS` in `lib/basemap.ts` |
| URL parameters and defaults | `config.ts` |
| AI prompts in the footer | `PROMPTS` in `components/FooterPrompts.tsx` |
| Dialog behavior and look | `components/Dialog.tsx`, and the dialogs section of `styles.css` |
| Unpublish confirmation text | `TripAdminActions` in `components/OwnerMode.tsx` |
| Error screen of a trip page, and its owner text | `components/TripLoadError.tsx` |
| How long the page waits for a re-published trip | `REPUBLISH_LOOK_TIMES_MS` and `REPUBLISH_GIVE_UP_MS` in `lib/republish.ts` |

`styles.css` is the only stylesheet. Its variables are at the top, followed by one commented section per area of the page. The layout switches to a single column below 900 px.

## Libraries

Everything in `lib/` is plain TypeScript with no React. Most files have a unit test beside them.

| File | Contents |
|---|---|
| `atlas.ts` | Loads and parses `atlas/data.json`; map bounds, trip links and route colors |
| `basemap.ts` | Map styles, the OpenStreetMap fallback, route bounds |
| `brushLink.ts` | Selection and live-follow rules |
| `colors.ts` | Event colors and labels |
| `focusTrap.ts` | The controls Tab stops on inside a dialog, and where each Tab press moves focus |
| `format.ts` | Dates, times and lengths |
| `liveFeed.ts` | Finds the selected event again after a poll replaces the list |
| `mapPort.ts` | Interface between the selection hook and the map |
| `media.ts` | Resolves the photo, poster and recording paths in a trip's `data.json` against the trip's folder; reads `media` and `transcript`; the players' source, `preload` and label |
| `owner.ts` | Owner requests: insert, publish, unpublish |
| `pointer.ts` | Mouse or touch, so a tap on a trip opens it directly |
| `republish.ts` | The trip a `trips/<id>` path names, and when the page looks for a re-published trip |
| `staleness.ts` | Whether a trip still counts as live, and the banner text |
| `timeline.ts` | Timeline layout, hit testing and clock formats |
| `tripIndex.ts` | Loads the footer's trip list |

`types.ts` has the shapes of `data.json` and `live.json`. To show a new event type, add it to `EvType` there; the compiler then points to the missing entries in `lib/colors.ts`.
