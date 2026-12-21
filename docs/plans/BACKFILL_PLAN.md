# Backfilling past places

A design for adding places visited before the app existed, from memory or from old photos, through an ordinary "write a post" screen on the iPhone or the website.

![Wireframe: suggestions, composer and the resulting atlas](../diagrams/backfill-wireframe.svg)

## Ways in

| Where the photos are | Gather | Review and post |
|---|---|---|
| iPhone photo library | The app suggests trips from the library | iPhone composer |
| A folder on a laptop | Claude stages one folder per trip | Web importer (drag the folders in), or Claude runs `just import-photos` once you approve |
| A folder, already sorted | By hand | Web importer, or `just import-photos` |
| Memory only | n/a | Either composer, with no photos |

All three posting paths send the same events, so a trip looks the same however it arrived.

## What the screens do

**Past places** (new screen in the iPhone app)

- *Suggested* lists past trips found in the photo library, each with a place, dates and a photo count.
- *Add a place from memory* opens an empty post.
- *Drafts* and *Posted* hold everything else.

**New post** (iPhone and web)

| Field | Required | Notes |
|---|---|---|
| Where | yes | Place search (iPhone) or a click on the map (web). A post can hold several places, in order. |
| When | yes | An exact range, or only a month, season or year. |
| Title | no | Defaults to "Place · When". |
| Photos | no | Preselected when the post came from a suggestion or a staging folder. |
| Story | no | Free text. |

Where and When alone make a valid post, so a list of remembered places can be entered quickly and filled in later as drafts.

**Import** (new owner-only page on the website, `/?import`)

Works in any desktop browser with the owner token, so the laptop needs no checkout of this repo.

- Drop one or more folders on the page, or pick one. Each folder becomes a draft post. A `post.json` in the folder fills in the fields. *New post* starts an empty draft for a place from memory.
- Each draft shows a photo grid in capture order, a map of the geotagged photos and places, and the date range.
- Badges mark photos with no capture time, no location, inside a privacy zone, or in a format the browser cannot decode. Photos inside a privacy zone start excluded.
- Click a photo to exclude it, star one as the cover, and edit the post's fields.
- *Post* resizes each photo to the app's Optimized size in a Web Worker, which drops EXIF, then uploads it with progress and retries. A "keep private" switch posts the trip hidden.
- Drafts, resized photos and upload status live in IndexedDB, so a closed tab resumes where it stopped.
- When the upload finishes, the page offers the trip link and a *Publish* button (the existing publish endpoint).

**Atlas** (web homepage)

- Trips are grouped by year.
- A post with a single place shows as a pin. The map currently draws only trips with a route of two or more points.

## A post is a trip

Each post becomes its own trip. The trip page, atlas, MCP tools, re-publish and unpublish then work on it without new concepts, and no route line connects places from different years.

| Post field | Event | Details |
|---|---|---|
| Title, start | `trip_start` | `text` = title, `meta.importedAt`, `meta.datePrecision` |
| Each place | `note` | `meta.lat`, `meta.lon`, `meta.placeName` |
| Each photo | `photo` | Capture time and location from the photo, `meta.importedAt` |
| Story | `trip_summary` | Shown at the top of the trip page |
| End | `trip_end` | |

- **Trip id** is created with the draft: stored on the phone, written into `post.json` by Claude, or kept in IndexedDB by the web page. A retried upload, or a photo added to the folder later, lands in the same trip.
- **Photo ids** are `uuidFromSha256(file bytes)`, as in `just import-photos`. The web page computes the same id with `crypto.subtle`, so the CLI and the browser never upload the same photo twice. A photo belongs to one trip.
- **Fuzzy dates:** `createdAt` must be an exact time, so the composer uses local noon on the first day of the period. `meta.datePrecision` (`day`, `month`, `season`, `year`) tells the viewer to print "Summer 2014".
- **Several places with one fuzzy date** are spaced a minute apart to keep their order.
- **Time zone** comes from the place on that date, not from the device. Older cameras record local time with no offset. The post's `timeZone` (an IANA name) converts those times; the browser and Node both do this with `Intl`.

## Staging folders

A staging folder is one trip: the chosen photos, copied from the originals, plus a `post.json`. Claude writes them; the web importer and `just import-photos` read them.

```
~/Pictures/WOS staging/
  2019-09 Iceland/
    post.json
    IMG_4411.HEIC
    IMG_4415.HEIC
    …
  2014-07 Lisbon/
    post.json
    …
```

```json
{
  "tripId": "0b6c5c1e-8f0a-4d6f-9a43-5f2a1c7e9d10",
  "title": "Iceland · Sep 2019",
  "when": { "start": "2019-09-04", "end": "2019-09-12", "precision": "day" },
  "timeZone": "Atlantic/Reykjavik",
  "places": [
    { "name": "Reykjavík", "lat": 64.146, "lon": -21.942 },
    { "name": "Vík", "lat": 63.419, "lon": -19.006 }
  ],
  "cover": "IMG_4415.HEIC",
  "story": ""
}
```

- Every field is optional. Without `post.json` the folder name is the title and the photos give the dates.
- Deleting a photo from the folder is how to drop it before upload.
- A zod schema for `post.json` goes in `services/shared`, used by the CLI and by the web importer's tests.

## Gathering photos with Claude for Desktop

**Recommended flow**

1. Give Claude the photo folder (Cowork's folder access) and ask, for example, "find Iceland in September 2019 and Lisbon in summer 2014", or "what trips do I seem to have from 2012 to 2016?".
2. Claude indexes the folder once, picks candidates by date and location, and drops bursts, near-duplicates and screenshots.
3. Claude copies about 20 to 40 photos per trip into a staging folder and writes `post.json` with a title, dates, time zone, places and a draft story.
4. You review. Open the staging folders in Finder to delete what you don't want, or skip straight to the web importer, which is the same grid with the same controls.
5. Upload. Either drag the staging folders onto `/?import`, or tell Claude which folders are approved and it runs `just import-photos <folder> --dry-run`, shows the plan, then uploads.

Dragging into the browser works from every Claude setup and keeps the owner token out of Claude's environment, so it is the default. Having Claude upload needs a Claude Code session on the laptop (the Code tab in Desktop, or the CLI) with this repo checked out, Node installed and `WOS_OWNER_TOKEN` set in the shell.

**A skill, `stage-trip-photos`**

A skill fits better than a connector: the photos are local files, and the work is reading metadata and copying files.

- `SKILL.md`: the flow above, the folder layout and `post.json` format, and the rules: copy, never move or edit originals; upload only folders the user has approved in the conversation; leave out photos taken at places the user names as homes.
- `scripts/index_photos.py`: walks the folder recursively and writes `index.json` with path, capture time, offset, GPS, camera and pixel size for each file. Reads EXIF with `exiftool` and falls back to Google Takeout's sidecar `.json` files when EXIF has no time or location. Also prints suggested trips using the iPhone's grouping rules below.
- Claude looks at small thumbnails, made with `sips -Z 512` or Pillow, to choose between similar shots. Viewing full-size images costs far more tokens.
- The skill lives in `.claude/skills/stage-trip-photos/`, where Claude Code finds it. For Claude Desktop, `just package-skill stage-trip-photos` zips it for *Plugins → Add → Upload plugin*.

**To check before building**

- Cowork runs file work in a sandbox VM. Run the index script there against a small folder to confirm `exiftool` (or Python with HEIC support) is available and that copying into a new folder works.
- Cowork's access to outside HTTPS hosts is not documented for personal accounts. The flow does not need it; if it turns out to work, Claude could upload from Cowork too.
- An Apple Photos library (`Photos Library.photoslibrary`) is not a plain folder. Export the photos first (*File → Export → Export Unmodified Originals*), or let the skill call `osxphotos` if it is installed.

**Why not a connector**

The MCP server runs in AWS and cannot see the laptop's files. Write tools on it (T-13) would mean passing every photo through a tool call as base64, slowly and within the API's 4 MB limit. The existing read-only connector is still useful during gathering: `list_trips` shows which trips are already imported.

## Finding past trips in a photo library

The iPhone runs this against PhotoKit, entirely on the phone. `index_photos.py` runs the same steps against a folder.

1. Take photos that have a date and location. Skip screenshots.
2. Drop photos inside a privacy zone or near a home. Homes need date ranges, since they change over the years.
3. Start a new group after a 36-hour gap or a 75 km jump, then merge neighbouring groups until the next return home.
4. Keep groups of three or more photos. Add photos without a location to the group that covers their date.
5. Name each group by reverse geocoding and preselect about 12 photos, favourites first.

The thresholds are starting points to tune against a real library. Skipped suggestions stay hidden.

PhotoKit exposes the date and location of every photo in the library, including ones stored only in iCloud, so the phone's suggestions need no downloads. On the iPhone the Outbox already handles offline use, and maps and time zones for a searched place come with iOS.

## Changes needed

**API** ([ledger.ts](../../services/api/src/ledger.ts))

- `trip_start` with `meta.visibility: "hidden"` starts the trip unpublished. The existing publish endpoint makes it public.

**Shared** ([services/shared](../../services/shared/src))

- `postManifestSchema` for `post.json`.

**Graph writer and publishers**

- Carry `datePrecision` and `placeName` into `data.json` and the atlas. The published schemas reject unknown fields, so the publisher and viewer change together.

**Web**

- Import page: `mode: 'import'` in [config.ts](../../web/src/config.ts), owner token required.
- `web/src/lib/import/`: folder reading (drop and `webkitdirectory`), EXIF with `exifr` (a new web dependency, already used by the CLI), `post.json` parsing, grouping, privacy-zone checks against `GET /v1/privacy-zones`, envelope building, and the resize worker. Tests check the envelopes against the shared schema and the photo ids against `uuidFromSha256`.
- Upload queue with IndexedDB persistence, concurrency 3 and retry, posting multipart to `/v1/produce` like owner mode's insert.
- Viewer: year groups and single-place pins on the atlas, and fuzzy date formatting.
- HEIC: Safari on macOS decodes it, Chrome and Firefox do not. The page says to use Safari when a folder holds HEIC files; the skill can also convert to JPEG with `sips` while staging, after checking that GPS survives.

**CLI** ([import-photos.ts](../../tools/src/import-photos.ts))

- Read `post.json`: its `tripId` replaces the id derived from the folder, and its title, places, story, time zone and precision produce the same events as the web importer.
- Check photos against the privacy zones before uploading, as the web page does.

**Claude skill**

- `.claude/skills/stage-trip-photos/` with `SKILL.md` and `scripts/index_photos.py`, and the `just package-skill` recipe.

**iPhone app**

- The two new screens, a draft store and the photo-library scan. Reading the whole library needs the full Photos permission; the current picker does not.
- `EventStore.create` stamps the current trip and the phone's time zone on every event. Backfilled events need their own.
- *Photo / Video → Choose from library* records an old photo with today's date and the phone's current location. It should use the photo's own.

## Privacy

- Originals stay on the device. The library scan and Claude's index stay local; only photos chosen for a post are uploaded, resized and without EXIF.
- Privacy zones apply to past photos as well. Add zones for previous homes before the first scan. The web importer and the CLI exclude photos inside a zone unless you include them by hand, and the publisher scrubs coordinates inside zones in any case.
- Give the laptop its own owner token (`just mint-token --role owner --label laptop --ttl 30d`) and revoke it when the backfill is done.
- Posts are public once published.

## Order of work

The old photos are on the laptop, so the laptop path comes first.

1. `post.json` schema, and the CLI reading it. With the skill, this already covers Claude staging and uploading from a Claude Code session.
2. `stage-trip-photos` skill, tested in Cowork and in the Code tab.
3. API: hidden `trip_start`.
4. Web importer.
5. Atlas pins, year groups and fuzzy dates.
6. iPhone composer.
7. iPhone photo-library suggestions.

## Decisions to make

| Question | Suggestion |
|---|---|
| Does *Post* publish at once, or keep the post hidden until a second step? | Publish at once, with a "keep private" switch on the composer |
| Can a post be edited after posting? Titles, captions and stories can be edited and photos deleted today; times and places cannot (T-46). | Enough for now |
| Should backfilled posts look different on the atlas? | Same list, with a small "from memory" label when there are no photos |
| Who uploads staged folders: you in the browser, or Claude after approval? | The browser by default; Claude from a Code session for large batches |
| How many photos per trip should Claude stage by default? | About 30, and say how many it left out |
