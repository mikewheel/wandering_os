# Backfilling past places

A design for adding places visited before the app existed, from memory or from the photo library, through an ordinary "write a post" screen.

![Wireframe: suggestions, composer and the resulting atlas](../diagrams/backfill-wireframe.svg)

## What the screens do

**Past places** (new screen in the iPhone app)

- *Suggested* lists past trips found in the photo library, each with a place, dates and a photo count.
- *Add a place from memory* opens an empty post.
- *Drafts* and *Posted* hold everything else.

**New post**

| Field | Required | Notes |
|---|---|---|
| Where | yes | Place search or a long-press on a map. A post can hold several places, in order. |
| When | yes | An exact range, or only a month, season or year. |
| Title | no | Defaults to "Place · When". |
| Photos | no | Preselected when the post came from a suggestion. |
| Story | no | Free text. |

Where and When alone make a valid post, so a list of remembered places can be entered quickly and filled in later as drafts.

**Atlas** (web homepage)

- Trips are grouped by year.
- A post with a single place shows as a pin. The map currently draws only trips with a route of two or more points.

## Why the iPhone app

- PhotoKit exposes the date and location of every photo in the library, including ones stored only in iCloud, so suggestions need no downloads.
- The Outbox already handles offline use, and the server ignores duplicates.
- Maps and time zones for a searched place come with iOS.

A web version of the composer can follow for typing long stories on a laptop. It would post the same events.

## A post is a trip

Each post becomes its own trip. The trip page, atlas, MCP tools, re-publish and unpublish then work on it without new concepts, and no route line connects places from different years.

| Post field | Event | Details |
|---|---|---|
| Title, start | `trip_start` | `text` = title, `meta.importedAt`, `meta.datePrecision` |
| Each place | `note` | `meta.lat`, `meta.lon`, `meta.placeName` |
| Each photo | `photo` | Capture time and location from the photo, `meta.importedAt` |
| Story | `trip_summary` | Shown at the top of the trip page |
| End | `trip_end` | |

- **Ids** are created with the draft and stored on the phone, so a retried upload changes nothing.
- **Fuzzy dates:** `createdAt` must be an exact time, so the app uses local noon on the first day of the period. `meta.datePrecision` (`day`, `month`, `season`, `year`) tells the viewer to print "Summer 2014".
- **Several places with one fuzzy date** are spaced a minute apart to keep their order.
- **Time zone** comes from the place on that date, not from the phone.

## Finding past trips in the photo library

Runs entirely on the phone:

1. Take photos that have a date and location. Skip screenshots.
2. Drop photos inside a privacy zone or near a home. Homes need date ranges, since they change over the years.
3. Start a new group after a 36-hour gap or a 75 km jump, then merge neighbouring groups until the next return home.
4. Keep groups of three or more photos. Add photos without a location to the group that covers their date.
5. Name each group by reverse geocoding and preselect about 12 photos, favourites first.

The thresholds are starting points to tune against a real library. Skipped suggestions stay hidden.

## Changes needed

**API** ([ledger.ts](../../services/api/src/ledger.ts))

- `trip_start` replaces the whole trip record. A repeated `trip_start`, which any retry or second import sends, erases the hidden flag and the graph-writer's position. It must update the record instead.
- `trip_start` with `meta.importedAt` must not mark the trip live or make it the active trip.
- `trip_start` with `meta.visibility: "hidden"` starts the trip unpublished. The existing publish endpoint makes it public.

**Graph writer and publishers**

- Treat an imported trip as archived from its first event.
- Carry `datePrecision` and `placeName` into `data.json` and the atlas. The published schemas reject unknown fields, so the publisher and viewer change together.

**iPhone app**

- The two new screens, a draft store and the photo-library scan. Reading the whole library needs the full Photos permission; the current picker does not.
- `EventStore.create` stamps the current trip and the phone's time zone on every event. Backfilled events need their own.
- *Photo / Video → Choose from library* records an old photo with today's date and the phone's current location. It should use the photo's own.

**Web viewer**

- Year groups and single-place pins on the atlas, and fuzzy date formatting.

## Privacy

- The library scan stays on the phone. Only photos chosen for a post are uploaded, resized and without EXIF.
- Privacy zones apply to past photos as well. Add zones for previous homes before the first scan.
- Posts are public once published.

## Order of work

1. API fixes, with tests.
2. Composer with place, date, photos and story.
3. Atlas pins, year groups and fuzzy dates.
4. Photo-library suggestions.
5. Web composer.

For a large folder of photos, `just import-photos <folder> --name "'Iceland · Sep 2019'"` already creates one trip per folder.

## Decisions to make

| Question | Suggestion |
|---|---|
| Does *Post* publish at once, or keep the post hidden until a second step? | Publish at once, with a "keep private" switch on the composer |
| Can a post be edited after posting? Title and story can be sent again; events, photos included, cannot be removed today. | Allow title and story edits first; add removal when needed |
| Should backfilled posts look different on the atlas? | Same list, with a small "from memory" label when there are no photos |
