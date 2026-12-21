# UI polish

Parts of the published pages and the iPhone app that look unfinished. The direction of a redesign is open. Each row is a candidate, not a decision.

## Published pages

| Where | What looks unfinished |
|---|---|
| Trip page | The header fills about 40% of a desktop window and half of a phone screen before the map. |
| Trip page | The first card is an empty "Trip begins". |
| Trip page | The header says "1692 events" and the card below says "1 / 63". The first counts location points, the second only published events. |
| Trip map | Markers overlap where captures are dense. The bright basemap clashes with the dark page. |
| Homepage map | Opens on New Hampshire instead of framing the trips. |
| Homepage | A lone bot reply appears among the stray captures. |

## iPhone app

| Where | What looks unfinished |
|---|---|
| Every screen | Unstyled system lists. |
| Home screen and Settings | The app is still named "Event Producer". |

## Where the code is

- Published pages: [web/](../../web/README.md). `npm run dev` in `web/` serves them with fixture data.
- iPhone app: [app/](../../app/README.md).
