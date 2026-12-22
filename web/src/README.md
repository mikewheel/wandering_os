# Viewer source

`main.tsx` renders `App` in `App.tsx`. `App` shows `AtlasView` when the URL names no trip, and `Viewer` (same file) when it does.

```text
main.tsx
└── App                     settings, page choice, first fetch
    ├── AtlasView           homepage: world map, trip list, strays
    │   └── BasemapSwitcher
    └── Viewer              trip page: live polling, owner token, selected event
        ├── HeaderIntro     name, dates, stats, summary
        │   └── OwnerGear       token entry, re-publish, unpublish
        ├── MapView         route, stays, event markers
        │   └── BasemapSwitcher
        ├── StalenessBanner "Last heard from Mike 2h 14m ago"
        ├── EventCard       one event, previous/next, swipe
        │   └── InsertComposer  owner's backdated note
        ├── TimelineScrubber    event dots, true-time strip, clock readouts
        ├── LivePill        "LIVE · following" or "Jump to live"
        └── FooterPrompts   AI prompts, MCP command, trip list
```

`OwnerGear` and `InsertComposer` are in `components/OwnerMode.tsx`; `StalenessBanner` and `LivePill` are in `components/LiveStatus.tsx`. The other components have a file each.

## How the map, card and timeline stay linked

The index of the selected event is the only selection state. [lib/brushLink.ts](lib/brushLink.ts) is a reducer that owns it, along with whether the viewer is following a live trip.

1. Marker clicks, the card, the timeline, the keyboard and `#e=` links call `nav(index, source)`. A live poll calls `sync`.
2. [hooks/useBrushLink.ts](hooks/useBrushLink.ts) runs the reducer. When the selected event changes, it updates the URL, pans the map if the event is off screen, and preloads the neighboring photos.
3. `Viewer` passes the new index to the map, card and timeline.

The hook reaches the map through the two-method interface in [lib/mapPort.ts](lib/mapPort.ts), so tests run without WebGL.

## Where to make a change

| To change | Edit |
|---|---|
| Layout, spacing, type, colors | `styles.css` |
| Event colors and labels | `lib/colors.ts`. `styles.css` repeats the colors as variables, so update both. |
| Event card contents per type | `CardBody` in `components/EventCard.tsx` |
| Route and stay drawing | `addTripLayers` in `components/MapView.tsx`, `addAtlasLayers` in `components/AtlasView.tsx` |
| Map styles on offer | `OPENFREEMAP_STYLES` in `config.ts` and `BASEMAPS` in `lib/basemap.ts` |
| URL parameters and defaults | `config.ts` |
| AI prompts in the footer | `PROMPTS` in `components/FooterPrompts.tsx` |

`styles.css` is the only stylesheet. Its variables are at the top, followed by one commented section per area of the page. The layout switches to a single column below 900 px.

## Libraries

Everything in `lib/` is plain TypeScript with no React. Most files have a unit test beside them.

| File | Contents |
|---|---|
| `atlas.ts` | Loads and parses `atlas/data.json`; map bounds, trip links and route colors |
| `basemap.ts` | Map styles, the OpenStreetMap fallback, route bounds |
| `brushLink.ts` | Selection and live-follow rules |
| `colors.ts` | Event colors and labels |
| `format.ts` | Dates and times |
| `liveFeed.ts` | Finds the selected event again after a poll replaces the list |
| `mapPort.ts` | Interface between the selection hook and the map |
| `media.ts` | Resolves the photo paths in a trip's `data.json` against the trip's folder |
| `owner.ts` | Owner requests: insert, publish, unpublish |
| `pointer.ts` | Mouse or touch, so a tap on a trip opens it directly |
| `staleness.ts` | Whether a trip still counts as live, and the banner text |
| `timeline.ts` | Timeline layout, hit testing and clock formats |
| `tripIndex.ts` | Loads the footer's trip list |

`types.ts` has the shapes of `data.json` and `live.json`. To show a new event type, add it to `EvType` there; the compiler then points to the missing entries in `lib/colors.ts`.
