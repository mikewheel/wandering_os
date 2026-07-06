# Trip viewer (`web/`)

This folder is the web page friends open to follow a trip. It is a single
screen that shows the same trip three ways at once: a map with the walking
route and photo markers, one event card at a time (a slideshow of photos and
notes), and a timeline you can drag. The three views are **brushed and
linked**: selecting an event in any one of them — clicking a map marker,
pressing the card's next button, dragging the timeline cursor — moves the
other two to the same event. There is exactly one piece of selection state,
and every view renders from it.

## How it fits into Wandering OS

Wandering OS is a field-logging system: an iOS app captures events (photos,
notes, audio, location) during a trip, a pipeline processes them, and two
small cloud functions write each trip out as plain JSON files into a storage
bucket. This viewer is a static website in the same bucket. It has no server
of its own — everything it does at runtime is the browser downloading files
and, in owner mode only, one authenticated upload.

What it consumes (all plain HTTPS GETs from the browser):

- `<site>/<tripPath>/data.json` — the whole trip: metadata, route, stops,
  events. With no trip in the URL at all the page renders the **atlas
  homepage** instead (see below); `fixtures/sf-archived` survives as the
  sanitize fallback for a bad `?trip=`.
- `<site>/<tripPath>/live.json` — a small status file (live or archived, time
  of the last event). Optional; if missing, the `status` field inside
  `data.json` decides.
- `<site>/atlas/data.json` — the homepage atlas (PRD §9.7): every visible
  trip's route silhouette + counts and the untripped stray captures,
  maintained by the same publisher Lambdas. In local dev the committed
  `fixtures/atlas/data.json` stands in when the real file 404s.
- `<site>/trips/index.json` — the published half of the footer's trip
  switcher: one `{id, name, startedAt, endedAt, status}` entry per published
  trip, upserted by the publisher Lambdas every time a trip publishes — so a
  trip appears in the switcher from its first publish onward.
- `<site>/fixtures/index.json` — the demo half of the same list, committed
  with the viewer build.
- Map tiles from OpenFreeMap (and, only if that fails, OpenStreetMap).

What it produces:

- Owner mode only: `POST <apiBase>/v1/produce` with an
  `Authorization: Bearer <owner token>` header — a backdated note sent to the
  same ingest API the iOS app uses ([src/lib/owner.ts](src/lib/owner.ts)).
- Browser storage: the owner token, under the localStorage key
  `wos.ownerToken`, and the basemap switcher's choice under `wos.mapStyle`.
- The URL: the hash becomes `#e=<eventId>` as you navigate, so every event is
  linkable.

Commands (run inside `web/`, after one `npm ci` at the repo root):
`npm run dev` to run locally, `npm test` and `npm run test:e2e` to test,
`npm run build` to build. Details in
[How to run and test it](#how-to-run-and-test-it).

## Web concepts you need

Ten terms, one sentence each. Skip this if you build websites already.

| Term | Meaning |
| --- | --- |
| SPA | A single-page application: the browser loads one HTML page once, and JavaScript updates it in place instead of navigating to new pages. |
| React | A JavaScript library for building a page out of components; this app uses it. |
| Component | A self-contained piece of the page (the map, one event card) written as a function that returns what to draw. |
| TypeScript | JavaScript with type annotations that are checked at build time and then removed. |
| Vite | The build tool: it runs the local development server and turns the TypeScript/React source into plain HTML, JavaScript, and CSS files a browser can run. |
| fetch | The built-in browser function for making an HTTP request from JavaScript — here, downloading JSON files. |
| JSON | The plain-text data format those files use (`data.json`, `live.json`). |
| Query parameter | The `?key=value` part of a URL; this page reads its settings from there at load time. |
| localStorage | A small key-value store the browser keeps per website, surviving reloads; here it holds only the owner token. |
| CDN | A content delivery network — servers that cache static files close to visitors; this site is served through Amazon's CDN, CloudFront. |

## The screen, top to bottom

[src/main.tsx](src/main.tsx) mounts `App`
([src/App.tsx](src/App.tsx)) into the page's single empty `<div>`. `App`
reads the URL settings ([src/config.ts](src/config.ts)), fetches the trip,
and shows a loading or error screen until data arrives. Then it renders
`Viewer`, which owns the live-poll timer and the owner token and composes
five children:

- `HeaderIntro` ([src/components/HeaderIntro.tsx](src/components/HeaderIntro.tsx))
  — trip name, date range, stats, summary, with the owner gear button tucked
  in its corner.
- `MapView` ([src/components/MapView.tsx](src/components/MapView.tsx)) — the
  map pane; a staleness banner
  ([src/components/LiveStatus.tsx](src/components/LiveStatus.tsx)) overlays it
  when a live trip has gone quiet.
- `EventCard` ([src/components/EventCard.tsx](src/components/EventCard.tsx))
  — one event at a time with previous/next buttons and swipe support; in
  owner mode it also offers "+ insert here" buttons.
- `TimelineScrubber` ([src/components/TimelineScrubber.tsx](src/components/TimelineScrubber.tsx))
  — the timeline, drawn as a dot rail: one colored dot per event, evenly
  spaced so dots never bunch into untappable clusters (it pans sideways when
  a trip has more dots than the row fits, keeping the selected one centered).
  A slim strip below keeps the true clock: translucent bands for stops, faint
  ticks for the walking track, and a small outline showing which part of the
  trip the visible dots cover. Two small LCD-style readouts under the rail
  show the selected event's capture time and how long after the trip start it
  happened. Dragging snaps to the nearest dot; fully keyboard-operable. The
  layout math lives in [src/lib/timeline.ts](src/lib/timeline.ts). The "LIVE"
  pill sits beside it on live trips.
- `FooterPrompts` ([src/components/FooterPrompts.tsx](src/components/FooterPrompts.tsx))
  — copy-paste AI prompts, a one-line command for connecting an AI assistant
  over MCP (Model Context Protocol, a standard for wiring assistants to data
  sources), and a trip switcher fed by the two index files — published trips
  first, each with its date range ([src/lib/tripIndex.ts](src/lib/tripIndex.ts)).

The map, card, and timeline stay in sync through one shared number:
`activeIndex`, the position of the selected event. The [useBrushLink](src/hooks/useBrushLink.ts) hook
manages it, and the actual rules live in a pure state machine with no React
and no browser calls ([src/lib/brushLink.ts](src/lib/brushLink.ts)), which is
what makes "all views agree" a testable claim. The hook talks to the map only
through a two-method interface ([src/lib/mapPort.ts](src/lib/mapPort.ts)), so
tests can fake the map entirely.

## Where the data comes from, per mode

The viewer has one code path and four situations it can find itself in.

**Atlas mode (the default at `/`).** With no trip in the URL (no `?trip=`
parameter and no `/trips/<tripId>/` path) the page renders the homepage
atlas (PRD §9.7): one world map of every published trip plus the untripped
stray captures, from `atlas/data.json` — falling back to the committed
`fixtures/atlas/data.json` when no real atlas exists (local dev). Trip cards
click through to the single-trip viewer.

**Fixture mode.** `?trip=fixtures/sf-archived` (or `sf-live`) loads one of
the two fake trips committed under [public/fixtures](public/fixtures)
(`sf-archived` and `sf-live`, plus `index.json` and `atlas/`). The trips are
generated by `npx tsx tools/src/fixtures.ts`
([tools/src/fixtures.ts](../tools/src/fixtures.ts)), byte-identical on every
rerun — do not edit them by hand. This mode needs no backend and no cloud
account: the dev server serves the committed files.

**Archived mode.** A finished trip. The page fetches `data.json` once and
never polls. Real published trips live under `trips/<tripId>/` in the bucket,
written by the publisher Lambda (a small cloud function). That publishing
flow is integration-tested; as of July 2026 no real trip has been published
in production.

**Live mode.** When `live.json` (or `trip.status` in `data.json`) says
`live`, the browser re-fetches both files every 30 seconds (`POLL_MS` in
[src/App.tsx](src/App.tsx)). On the server side, the live-publisher Lambda
regenerates those files as events arrive, debounced to at most one rewrite
per 45 seconds ([services/live-publisher/src/live.ts](../services/live-publisher/src/live.ts)),
and CloudFront caches `data.json` for 30 seconds to match the poll — so
polling stays cheap and a burst of events causes one rewrite, not ten. When a
poll replaces the whole event list, the selected event is re-found by id so
your place never jumps ([src/lib/liveFeed.ts](src/lib/liveFeed.ts)). While
you are "following", new events advance the card; navigating backwards
detaches, and a "Jump to live" chip reattaches. If no event arrives for 15
minutes, a banner narrates the gap ("Last heard from Mike 2h 14m ago",
[src/lib/staleness.ts](src/lib/staleness.ts)) — silence is part of the story,
not an error. Live mode is exercised by the end-to-end tests against the
`sf-live` fixture; it has not yet run against a real production trip.

**Owner mode.** The trip owner opens the gear panel in the header and pastes
their token (or the iOS app's Blog tab hands it over once as `?token=`, which
is stored and immediately stripped from the URL). The token lives in
localStorage under `wos.ownerToken` and is sent only as a bearer header on
`/v1/produce`. The extra UI it unlocks: "+ insert here" buttons between
cards, opening a composer that posts a backdated note into the gap. The note
is timestamped at the midpoint of its two neighbors so the pipeline slots it
between them, and `meta.recalledAt` records when it was really written
([src/lib/owner.ts](src/lib/owner.ts)). Friends never need a token — all
reads are public.

The data shapes (`TripData`, `Ev`, `LiveInfo`) are defined in
[src/types.ts](src/types.ts) and mirror what the publisher Lambdas write.

![Story graph shapes](../docs/diagrams/story-graph-shapes.svg)

Diagram index, sources, and editable Lucid versions:
[docs/diagrams](../docs/diagrams/README.md)

## How a trip URL works

A trip is addressed by a query parameter or, since July 2026, by a path —
the two forms are equivalent:

```
https://<site>/?trip=trips/<tripId>
https://<site>/trips/<tripId>/
```

`?trip=` names the folder (relative to the site root) where that trip's
`data.json` lives. The default is `fixtures/sf-archived`; published trips are
`trips/<tripId>`. The path form works in two halves: CloudFront rewrites a
`/trips/<tripId>/` request to the viewer's `index.html` at the edge (a
CloudFront function in
[infra/lib/web-stack.ts](../infra/lib/web-stack.ts); the slashless
`/trips/<tripId>` variant is redirected to the trailing-slash form), and
[src/config.ts](src/config.ts) reads the trip back out of
`location.pathname`. Only a single-segment path counts as a trip page —
deeper paths are the trip's own files — and `?trip=` wins if both are
present. This is also why the build uses absolute asset URLs (`base: '/'` in
[vite.config.ts](vite.config.ts)): the page may be *addressed* as
`/trips/<tripId>/`, but its files always live at the bucket root.

Whichever form names the trip, the value is sanitized — anything containing
`..`, `:`, or `//` falls back to the default fixture trip
([src/config.ts](src/config.ts)) — so the page can never be pointed at
another host or walked out of the bucket. The hash part (`#e=<eventId>`)
deep-links a specific event: the page restores both the card and the map
camera to it.

All URL parameters, each optional:

| Parameter | Meaning | Default |
| --- | --- | --- |
| `?trip=` | Trip folder to load | none — without it (and without a `/trips/<tripId>/` path) the page renders the atlas homepage; a *malformed* value falls back to `fixtures/sf-archived` |
| `?style=` | Map style URL, an OpenFreeMap style name (`liberty`, `bright`, `positron`, `dark`, `fiord`), or the literal `osm` for plain raster tiles | the basemap saved under `wos.mapStyle`, else OpenFreeMap "liberty" |
| `?api=` | Ingest API base for owner inserts | production API in production builds; empty in dev, so a stray insert fails visibly instead of writing to production |
| `?mcp=` | MCP endpoint shown in the footer | `<page origin>/mcp` |
| `?token=` | One-time owner-token handoff; stored, then removed from the URL | — |

The same defaults can be set at build time via the environment variables
`VITE_MAP_STYLE`, `VITE_API_BASE`, and `VITE_MCP_URL`; as of July 2026 none
are set in CI, so production behavior comes from the defaults in
[src/config.ts](src/config.ts).

## The map

MapLibre GL JS is an open-source JavaScript library that draws interactive
maps in the browser using WebGL, the browser's built-in graphics engine.
[MapView](src/components/MapView.tsx) uses it to draw the route as a line,
each stop ("stay") as a circle sized by how long the stop lasted, and one
clickable marker per event that has coordinates — with two fallbacks: if the
default vector style fails to load it swaps once to plain OpenStreetMap image
tiles, and if the browser has no WebGL at all the map pane shows a notice
while the cards and timeline keep working.

The pane has visible zoom buttons (a MapLibre `NavigationControl`, top
right), and a small basemap switcher (top left) offering the free
OpenFreeMap-hosted styles — Liberty (default), Bright, Positron, Dark, Fiord
— plus the plain OSM raster tiles. The choice is remembered in the browser
(localStorage `wos.mapStyle`); a `?style=` in the URL always wins over it.
Switching styles keeps the route, stays, and markers: sources and layers are
re-added on every style load. The default Liberty style draws extruded 3D
buildings when zoomed in; the viewer removes that layer on every style load
so buildings render flat.

## How to run and test it

No cloud account, no Docker, and no backend needed for any of this. Run
`npm ci` once at the repo root (it installs every workspace), then work
inside `web/`:

| Command | What it does |
| --- | --- |
| `npm run dev` | Local dev server; compiles on the fly and reloads the browser as you edit. Open the printed URL; add `?trip=fixtures/sf-live` for the live fixture. |
| `npm test` | Vitest unit tests — fast, run in jsdom, a simulated browser inside Node. |
| `npm run test:e2e` | Playwright end-to-end tests: builds the app, serves it on `127.0.0.1:4173`, and drives a real Chromium browser against the fixtures. Nothing needs to be running first. |
| `npm run build` | Type-checks, then writes the production site to `web/dist/`. |
| `npm run preview` | Serves the built `web/dist/` locally. |

Before the first `test:e2e`, run `npx playwright install --with-deps
chromium` once inside `web/`. The map and the fixtures' placeholder photos
load from public internet servers; everything else works offline.

Unit tests cover the selection state machine (including a randomized
100+-action drift test), the hook's inputs with a fake map, live-poll
remapping, staleness wording, config parsing, the timeline's dot-rail layout
and readout formatting (plus a component test for its rendering and
interaction), and the owner envelope and its error paths. The end-to-end tests
([e2e/viewer.spec.ts](e2e/viewer.spec.ts)) cover live follow/detach/reattach,
`#e=` deep links, the staleness banner, an owner insert failing visibly, and
the basic archived render with a marker click.

If you see a `web/coverage/` folder, it is generated test output (ignored by
git) and safe to delete.

## How it deploys

You never deploy this by hand — and since July 2026, merging alone does not
deploy it either. Pushes and pull requests touching `web/**` run the tests in
[.github/workflows/web-ci.yml](../.github/workflows/web-ci.yml) (unit tests
plus build, and Playwright, in parallel). Shipping the built viewer is a
separate, deliberate step: dispatch
[.github/workflows/web-deploy.yml](../.github/workflows/web-deploy.yml) from
GitHub's Actions tab (or `gh workflow run web-deploy.yml`), which re-runs the
tests and then syncs `web/dist` to the private blog bucket (S3, Amazon's file
storage) that CloudFront serves the site from. The sync uses
`--delete --exclude "trips/*"` so a viewer redeploy never erases published
trips living in the same bucket, and finishes by invalidating the CloudFront
cache. Cache rules by path: `live.json` is never cached, `data.json` and the trip
listing `trips/index.json` for 30 seconds, and the remaining files under
`trips/*` for up to a year (published assets are addressed by event id, so
they never change).
The hosting itself — bucket, CloudFront distribution, cache policies — is
defined in [infra/lib/web-stack.ts](../infra/lib/web-stack.ts).

## Known issues

None open. The one previously listed here — the footer trip switcher read
only `fixtures/index.json`, so published trips were reachable only through a
shared `?trip=` link — was fixed in July 2026: the switcher now merges the
publisher-maintained `trips/index.json` into its list
([src/lib/tripIndex.ts](src/lib/tripIndex.ts)). The deployed site keeps the
old behavior until the next web deploy is dispatched.

## Where to look next

- [src/types.ts](src/types.ts) — the exact data shapes the viewer renders.
- [public/fixtures/README.md](public/fixtures/README.md) — how the committed
  fixture trips behave and why the live one always looks stale.
- [services/shared](../services/shared) — the event contract shared by the
  whole pipeline.
- [docs/PRD.md](../docs/PRD.md) — the product spec; §9 covers live mode and
  backdated inserts, §12 the friend-facing prompts.
