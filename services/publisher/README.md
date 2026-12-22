# Publisher

Turns one trip into the static files behind its public page: JSON for the map and timeline, and photos and voice notes with their metadata removed. A run rebuilds everything from the graph or the archive and overwrites the previous files. The [live-publisher](../live-publisher/README.md) imports the same code to keep a page current during a trip.

![The web stack: publishers, blog bucket, CloudFront, viewer](../../docs/diagrams/stack-web.svg)

## Entry points

| Entry point | Started by |
|---|---|
| `handler` in [src/handler.ts](src/handler.ts), with `{"tripId": "<id>"}` | `POST /v1/trips/{tripId}/publish`, or `aws lambda invoke` |
| [tools/src/publish.ts](../../tools/src/publish.ts) | `just publish` |
| `publishTrip` in [src/core.ts](src/core.ts) | Both of the above, and the live-publisher |
| `publishAtlasStrays` in [src/atlas.ts](src/atlas.ts) | The live-publisher |

| Reads | Writes |
|---|---|
| Graph database or archive bucket, zones table, ledger table (visibility, holds, edits, deletes), assets bucket (original photos and voice notes) | Blog bucket |

```bash
just publish --trip <id>                  # one trip
just publish --trip <id> --from-archive   # skip the graph
just publish --atlas                      # rebuild the homepage map from every trip
```

## How a publish works

1. **Check visibility.** For a trip marked hidden in the ledger, or held until it ends, delete `trips/<id>/*`, remove it from the trip list and the homepage atlas, and stop. The result says which (`reason: 'hidden' | 'held'`).
2. **Load privacy zones** from DynamoDB, uncached, and the trip's edits and deletes from the ledger.
3. **Load the trip** from the graph. Any failure falls back to the S3 archive ([source.ts](src/source.ts)). Times and places, including those an edit set, come from here.
4. **Apply edits of the text and deletes** from the ledger ([revisions.ts](src/revisions.ts)), because the graph may not have them yet. A stay goes when an event captured inside it with coordinates is deleted. The capture time comes from the ledger (`fixT`), from the deleted fix still in the graph unless an edit moved it, or from the delete in the archive when the trip was loaded from there. Stays the live-publisher passes in from the bus pass the same check.
5. **Scrub, then simplify.** [scrub.ts](src/scrub.ts) removes or masks coordinates inside zones. [route.ts](src/route.ts) then reduces the route to 2,000 points and rounds to six decimals. Scrubbing first keeps hidden points from shaping the line.
6. **Publish files** ([assets.ts](src/assets.ts)). Photos are re-encoded to 1,600 px and 320 px JPEGs, and voice notes are copied into clean `.m4a` files ([media.ts](src/media.ts)). A photo that fails is published with `asset: null`, and a voice note whose file fails is published without `media`.
7. **Check again** for edits, deletes and a takedown that arrived during the run. A new text, time, place or delete starts over from step 3, with the trip loaded again.
8. **Write** `data.json` and `live.json`, remove the files of deleted events, then update the trip list and the atlas.

A trip without publishable events throws. If visibility, zones, edits or deletes cannot be read, the publish fails and nothing is written.

## Output contract

[src/schema.ts](src/schema.ts) defines every file as a strict zod schema that rejects unknown keys. The [web viewer](../../web/README.md) reads these files.

| Key in the blog bucket | Content | `Cache-Control` |
|---|---|---|
| `trips/<id>/data.json` | Trip, route, stays, events | `public, max-age=30` |
| `trips/<id>/live.json` | Status, latest event, statistics. The viewer polls it | `no-cache` |
| `trips/<id>/assets/<eventId>.jpg`, `.thumb.jpg` | Photos | One year, immutable |
| `trips/<id>/assets/<eventId>.m4a` | Voice notes | One year, immutable |
| `trips/index.json` | Id, name, dates, status and latest event time of each visible trip | `public, max-age=30` |
| `atlas/data.json` | Homepage map: a 100-point route per trip, plus events outside any trip ("strays") | `public, max-age=30` |
| `atlas/assets/*` | Photos and voice notes of strays | One year, immutable |

```json
{
  "trip": {
    "id": "sf-ai-week-2026", "name": "SF · Jun 2026",
    "startedAt": "2026-06-26T16:30:00.000Z", "endedAt": "2026-06-26T19:09:14.931Z",
    "tzOffsetMin": -420, "summary": "One long day on foot…", "status": "archived",
    "stats": { "km": 5.4, "days": 1, "events": 215 }
  },
  "route": { "type": "LineString", "coordinates": [[-122.402127, 37.783326], [-122.401878, 37.78343]] },
  "stays": [{ "coords": [-122.3905, 37.7925], "start": "…", "end": "…", "durationMin": 15 }],
  "events": [{
    "id": "53fcfa39-…", "type": "photo", "t": "2026-06-26T16:34:00.100Z",
    "text": "Badge pickup", "coords": [-122.399972, 37.785035],
    "asset": { "src": "assets/53fcfa39-….jpg", "thumb": "assets/53fcfa39-….thumb.jpg", "w": 1600, "h": 1200 },
    "replyTo": null
  }, {
    "id": "6b22a9fe-…", "type": "audio", "t": "2026-06-26T17:02:11.480Z",
    "text": "Sound of rain", "coords": [-122.398112, 37.786201], "asset": null, "replyTo": null,
    "media": { "kind": "audio", "src": "assets/6b22a9fe-….m4a", "durationSec": 10.7 },
    "transcript": "…"
  }]
}
```

- Coordinates are `[longitude, latitude]`.
- `trip.tzOffsetMin` is the trip's UTC offset in minutes as its `trip_start` recorded it, or `null` when unknown, for a client that shows times in the trip's local time. The schema makes it optional, so a page without it stays valid.
- A place set by an edit is published like a captured one: it joins the route, and the zones mask or remove it.
- `asset` and `media` paths are relative to `trips/<id>/`.
- `media` and `transcript` are present only when the event has them, so pages published before they existed stay valid. A voice note's caption is `text`, and `transcript` is the transcript the app made of its sound.
- The trip list and the atlas carry `lastEventAt`, which the viewer uses to stop showing a silent trip as live.
- `stats.events` counts every event in the trip, including location points. The `events` array holds only published types.
- A stay's `end` is the exact end Flink gave it; `durationMin` is rounded to the minute. A stay stored before the graph kept the exact end ends at `start` plus `durationMin`.

The page address is `/trips/<id>/`. A CloudFront function sends it to the viewer, which takes the trip id from the path.

### Voice notes

[media.ts](src/media.ts) copies the sound of a voice note into a new MP4 with [mediabunny](https://mediabunny.dev/), pinned to one version. The copy holds the AAC track and nothing else: no tags, no timed metadata tracks, and header dates of zero. Every file it writes must pass an allowlist of MP4 boxes before it is stored.

- The S3 object carries `v`, the pipeline version, and `d`, the duration. When `v` equals `MEDIA_PIPELINE_VERSION`, a publish reuses the file without downloading the original.
- A voice note is published without `media` when its original is missing, over 100 MB, unreadable or not AAC, or when its track has a name, which mediabunny would copy into the new file. The warning `media publish failed` gives the reason.
- When that happens to a file the bucket holds from another pipeline version, the old copy is deleted, with a video's poster, and the warning `stale media removed` lists the keys. A delete that fails fails the publish.
- The cleaner and the store also handle H.264 video, with its cover art published as a two-JPEG poster beside the `.mp4`. The publishers call them for audio events only, and `video` is absent from `PUBLISHED_EVENT_TYPES`.

#### After a change to the cleaner

A republished file keeps its key, and CloudFront and browsers cache it for up to a year. A fix to the cleaner reaches the public files in three steps:

1. Raise `MEDIA_PIPELINE_VERSION` in [media.ts](src/media.ts) and deploy the publishers (`backend-deploy.yml`).
2. Run `just publish --trip <id>` for each trip in `trips/index.json`, then `just publish --atlas` for the homepage strays. Every file is cleaned again, and the old copy of a file the new cleaner refuses is deleted.
3. Remove the old copies from CloudFront:

   ```bash
   DIST=$(aws cloudformation describe-stacks --stack-name WosWebStack \
     --query "Stacks[0].Outputs[?OutputKey=='DistributionId'].OutputValue" --output text)
   aws cloudfront create-invalidation --distribution-id "$DIST" --paths '/trips/*' '/atlas/assets/*'
   ```

A browser that fetched a file before keeps its copy until the year runs out. Nothing on the server can clear it.

### Concurrent writes to the atlas

The publisher writes the trips half of `atlas/data.json` and the live-publisher writes the strays half. Each write is conditional on the ETag it read, and retries up to three times.

## What friends never see

| Hidden | How |
|---|---|
| Coordinates inside privacy zones | Dropped or masked by [scrub.ts](src/scrub.ts), using the rules in [shared](../shared/README.md#privacy-zones). The text of the event is kept |
| Stays within 250 m of a zone | Treated as inside it |
| Deleted events | Left out, and their photos and voice notes removed from the bucket. The live-publisher also clears them from CloudFront |
| Stays around a deleted event with coordinates | Left out: the stay's place was computed from that event |
| A trip started with "Publish while live" off | Held: no files, and no entry in the trip list or the atlas, until `trip_end` or `POST /v1/trips/{tripId}/publish`. Its rule is `isHeld` in [shared](../shared/README.md) |
| Location points, sensor readings, Bluetooth, video, `llm_exchange` | Absent from `PUBLISHED_EVENT_TYPES` |
| GPS and camera details in photos | Re-encoding discards all metadata, after applying the rotation |
| Location, device details and dates in voice notes | Copying the sound into a new file leaves them behind |
| Device details, S3 keys, MIME types | Rejected by the strict schema |

`PUBLISHED_EVENT_TYPES` is `note`, `photo`, `audio`, `workout`, `bot_reply`, `trip_start`, `trip_end`, `trip_summary`, `trip_pause` and `trip_resume`. Adding a type exposes it on every existing trip at its next publish.

## Configuration

Set in [infra/lib/web-stack.ts](../../infra/lib/web-stack.ts). For the CLI, export them yourself.

| Variable | Required | Meaning |
|---|---|---|
| `WOS_WEB_BUCKET` | Yes | Blog bucket |
| `WOS_ASSETS_BUCKET` | Yes | Original photos and voice notes |
| `WOS_ZONES_TABLE` | Yes | Privacy zones table |
| `WOS_LEDGER_TABLE` | Lambda | Visibility, holds, edits and deletes. Without it the CLI publishes hidden and held trips too, and sees only the edits and deletes the graph has |
| `WOS_ARCHIVE_BUCKET` | This or a graph | Event archive |
| `WOS_GRAPH_SECRET_ARN` | This, the next row, or the archive | Secret with the AuraDB address and credentials (Lambda) |
| `WOS_GRAPH_URI`, `WOS_GRAPH_USER`, `WOS_GRAPH_PASSWORD` | | Direct graph connection (CLI) |
| `WOS_GRAPH_MODE` | No | `aura` (default) or `neptune`. Neptune also needs `WOS_NEPTUNE_ENDPOINT`, which the stack does not pass, so in that mode the deployed functions read the archive |
| `WOS_WEB_URL` | No | Site address the CLI prints after publishing |

## Tests

```bash
npm test --workspace services/publisher
```

- [test/golden.int.test.ts](test/golden.int.test.ts) publishes a trip from a Neo4j container. It needs Docker or `WOS_GRAPH_URI`.
- [test/assets.exif.test.ts](test/assets.exif.test.ts) writes GPS and camera tags into a photo and checks that they are gone afterwards. It needs `exiftool` (`brew install exiftool`).
- [test/media.exif.test.ts](test/media.exif.test.ts) does the same for voice notes and videos, including the timed location track of an iPhone clip, and for cover art used as a poster. It also needs `exiftool`. Its sample files and the scripts that made them are in [test/fixtures](test/fixtures/README.md).
- [src/scrub.ts](src/scrub.ts) and [src/media.ts](src/media.ts) must keep 100% branch coverage.

`sharp`, the image library, ships native binaries. [infra/lib/bundling.ts](../../infra/lib/bundling.ts) installs the linux-x64 build for Lambda, including when you bundle on a Mac.
