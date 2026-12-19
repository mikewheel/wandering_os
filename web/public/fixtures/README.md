# Viewer sample data

Made-up trips that let the viewer run and be tested without a backend. Open one with `?trip=fixtures/<folder>`.

| Path | Contents |
|---|---|
| `sf-archived/` | A finished one-day walk in San Francisco |
| `sf-live/` | A trip with status `live` and no end. Its dates are fixed, so the viewer treats it as finished unless the clock is set to July 2, 2026, as the browser tests do. |
| `index.json` | These two trips, for the footer's trip list |
| `atlas/data.json` | A sample atlas: both trips and three strays, one of them without a location |

Each trip folder has a `data.json` (trip details, route, stays, events) and a `live.json` (status, last event, stats). Photos are placeholder images from picsum.photos and need a network connection.

## Changing it

- **Trips and `index.json`:** edit the trip definitions in [tools/src/fixtures.ts](../../../tools/src/fixtures.ts) and run `npx tsx tools/src/fixtures.ts` from the repo root. The output is the same on every run. The script also writes this file, from its `README` constant.
- **`atlas/data.json`:** edit by hand. Trip ids in it are folder names. [services/publisher/test/atlas.test.ts](../../../services/publisher/test/atlas.test.ts) checks it against the publisher's schema.
