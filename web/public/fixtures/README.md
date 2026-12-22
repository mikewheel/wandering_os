# Viewer sample data

Made-up trips that let the viewer run and be tested without a backend. Open one with `?trip=fixtures/<folder>`.

| Path | Contents |
|---|---|
| `sf-archived/` | A finished one-day walk in San Francisco |
| `sf-archived/assets/` | One photo, its thumbnail and one voice note's recording, named by event id as the publisher names them |
| `sf-live/` | A trip with status `live` and no end. Its dates are fixed, so the viewer treats it as finished unless the clock is set to July 2, 2026, as the browser tests do. |
| `index.json` | These two trips, for the footer's trip list |
| `atlas/data.json` | A sample atlas: both trips and three strays, one of them without a location |

Each trip folder has a `data.json` (trip details, route, stays, events) and a `live.json` (status, last event, stats).

| Photo | Path in `data.json` | Needs |
|---|---|---|
| "Market Street canyon at golden hour" in `sf-archived` | `assets/<eventId>.jpg`, relative to the trip folder as in a published trip | Nothing |
| Every other photo | A picsum.photos URL | A network connection |

The voice note "Voice memo — sidewalk thoughts on eval harnesses" in `sf-archived` has a recording at `assets/<eventId>.m4a`, its length in `media.durationSec` and a `transcript`. The voice note in `sf-live` has none of these and shows its caption alone, as voice notes on older published pages do.

## Changing it

- **Trips, the photo, the recording and `index.json`:** edit the trip definitions in [tools/src/fixtures.ts](../../../tools/src/fixtures.ts) and run `npx tsx tools/src/fixtures.ts` from the repo root. The script draws the photo and copies the recording from [tools/fixture-media](../../../tools/fixture-media/README.md). The output is the same on every run.
- **`atlas/data.json`:** edit by hand. Trip ids in it are folder names. [services/publisher/test/atlas.test.ts](../../../services/publisher/test/atlas.test.ts) checks it against the publisher's schema.
