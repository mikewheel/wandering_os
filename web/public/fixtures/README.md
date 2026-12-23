# Viewer sample data

Made-up trips that let the viewer run and be tested without a backend. Open one with `?trip=fixtures/<folder>`.

| Path | Contents |
|---|---|
| `sf-archived/` | A finished one-day walk in San Francisco |
| `sf-archived/assets/` | The photos with their thumbnails and one voice note's recording, named by event id as the publisher names them |
| `sf-live/` | A trip with status `live` and no end. Its dates are fixed, so the viewer treats it as finished unless the clock is set to July 2, 2026, as the browser tests do. |
| `sf-live/assets/` | The photos with their thumbnails |
| `sf-video/` | A short finished walk with one video. It is left out of `index.json`. |
| `sf-video/assets/` | The video and its poster with the poster's thumbnail |
| `index.json` | `sf-archived` and `sf-live`, for the footer's trip list |
| `atlas/data.json` | A sample atlas: both listed trips and three strays, one of them without a location |
| `atlas/assets/` | The stray photo with its thumbnail and the stray voice note's recording |

Each trip folder has a `data.json` (trip details, route, stays, events) and a `live.json` (status, last event, stats).

Every trip's `trip.tzOffsetMin` is `-420`, San Francisco's summer time (UTC−07:00), so the owner's time editor shows the same clock times in any browser.

The photos have a place of their own. Every other event of a trip takes the route's and is marked `coordsFrom: "route"`, so the owner's edit dialog offers Remove place for the photos alone.

Every photo is a committed file, as in a published trip: `assets/<eventId>.jpg` with its thumbnail at `assets/<eventId>.thumb.jpg`, relative to the folder of the `data.json` that names it. The site's Content-Security-Policy loads images from the site alone, so a photo on another host would not show. The script draws one picture, a street canyon, at 4:3, 3:4 and 3:2, and the trips' photos take the three shapes in turn.

The voice note "Voice memo — sidewalk thoughts on eval harnesses" in `sf-archived` has a recording at `assets/<eventId>.m4a`, its length in `media.durationSec` and a `transcript`. The voice note in `sf-live` has none of these and shows its caption alone, as voice notes on older published pages do.

The video in `sf-video` has its file at `assets/<eventId>.mp4` and its size and length in `media`, and its poster is the event's `asset`. It sits in a trip of its own, which [services/publisher/test/schema.test.ts](../../../services/publisher/test/schema.test.ts) also checks against the publisher's schema.

## Changing it

- **Trips, the pictures, the recordings and `index.json`:** edit the trip definitions in [tools/src/fixtures.ts](../../../tools/src/fixtures.ts) and run `npx tsx tools/src/fixtures.ts` from the repo root. The script draws the photos and the poster and copies the recordings from [tools/fixture-media](../../../tools/fixture-media/README.md). The output is the same on every run.
- **`atlas/data.json`:** edit by hand. Trip ids in it are folder names. [services/publisher/test/atlas.test.ts](../../../services/publisher/test/atlas.test.ts) checks it against the publisher's schema. Then run `npx tsx tools/src/fixtures.ts`: it draws a picture for each stray `asset` and `thumb` and copies the fixture recording of each stray's `media.kind` to `media.src`, and stops if `media.durationSec` differs from the recording's.
