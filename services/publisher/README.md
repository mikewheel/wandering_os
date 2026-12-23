# Publisher

Turns one trip into the static files behind its public page: JSON for the map and timeline, and photos, voice notes and videos with their metadata removed. A run rebuilds everything from the graph or the archive and overwrites the previous files. The [live-publisher](../live-publisher/README.md) imports the same code to keep a page current during a trip.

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
| Graph database or archive bucket, zones table, ledger table (visibility, holds, edits, deletes), assets bucket (original photos, voice notes and videos, and their tags) | Blog bucket, and a tag on each original voice note or video that the cleaner refused |

```bash
just publish --trip <id>                  # one trip
just publish --trip <id> --from-archive   # skip the graph
just publish --atlas                      # rebuild the homepage map from every visible trip
```

## How a publish works

1. **Check visibility.** For a trip marked hidden in the ledger, held until it ends, or deleted (a `deletedAt` tombstone on its row), delete `trips/<id>/*`, remove it from the trip list and the homepage atlas, and stop. The result says which (`reason: 'hidden' | 'held' | 'deleted'`).
2. **Load privacy zones** from DynamoDB, uncached, and the trip's edits and deletes from the ledger.
3. **Load the trip** from the graph. Any failure falls back to the S3 archive ([source.ts](src/source.ts)).
   - A graph that cannot be reached counts as failed after five to eight seconds. One that goes silent after a query was sent takes two to four minutes.
   - The archive can lack events that the graph has, so the result of a publish says when the graph did not answer: `fromFallback` is true. It is false when the archive is the only source, and when the graph answered that it has no such trip.
   - The live-publisher [builds such a page again](../live-publisher/README.md#pages-built-from-the-archive), with sources that read both the graph and the archive and take the one that has every event ([compare.ts](src/compare.ts)). `POST /v1/trips/{tripId}/publish` and `just publish` build it once. When their log says `primary trip source failed — falling back to the S3 archive`, publish again once the graph is back. After an outage of more than about ten minutes, run the [replay](../../docs/GETTING_STARTED.md#185-fill-gaps-in-the-graph) instead: the graph lacks the events that arrived meanwhile, so a publish would drop them from the page, and the replay adds them and rebuilds the page.
   - The archive has no index by trip, so every archived event is read, twenty-five at a time.
   - Flink's stays are in the graph and not in the archive. A trip loaded from the archive keeps the stays that its page shows. A trip whose page was taken down has none to keep, so its stays come back with the next publish from the graph.
   - The archive drops every event of a trip that has an archived `trip_delete`, so a deleted trip cannot be published from it.
4. **Apply the edits and deletes** from the ledger ([revisions.ts](src/revisions.ts)), because the graph may not have them yet.
   - An edited event gets its newest text, time and place. A deleted one leaves.
   - A bot reply goes with its question when the question is deleted. The question comes from the archived reply's `meta.replyTo`, or in the graph from the reply's `REPLIES_TO` edge or else its node's `replyTo`.
   - Once an event moves or leaves, [projection.ts](src/projection.ts) works out the order of the events, the route, its length and the places that events borrow from it, by the rules the graph-writer keeps in the graph. The page is that of the revised events, however many of the edits and deletes the graph has.
   - A stay goes when an event captured inside it with coordinates is deleted. Its capture time comes from the ledger, or from the archive when the trip was loaded from there. Where the ledger does not say whether the event had coordinates, its place in the loaded trip does. The stays kept from the page, and those the live-publisher passes in from the bus, pass the same check.
5. **Scrub, then simplify.** [scrub.ts](src/scrub.ts) removes or masks coordinates inside zones. [route.ts](src/route.ts) then reduces the route to 2,000 points and rounds to six decimals. Scrubbing first keeps hidden points from shaping the line.
6. **Publish files** ([assets.ts](src/assets.ts)). Photos are re-encoded to 1,600 px and 320 px JPEGs. Voice notes and videos are copied into clean `.m4a` and `.mp4` files ([media.ts](src/media.ts)), and a video's cover art is re-encoded like a photo as its poster. A photo that fails is published with `asset: null`, and a voice note or video whose file fails is published without `media`.
7. **Check again** for edits, deletes and a takedown that arrived during the run. A new edit or delete starts over from step 3, with the trip loaded again. So does a build that encoded a photo or cleaned a recording, because the trip goes on meanwhile; the next build has the files and is quick. The fifth build is the last. When edits or deletes arrived during that one too, the publish fails.
8. **Write** `data.json` and `live.json`, remove the files of deleted events, then update the trip list and the atlas.
9. **Check visibility a last time.** A trip that was hidden during step 8 is taken down as in step 1.

A trip without publishable events throws. If visibility, zones, edits or deletes cannot be read, or edits and deletes keep arriving, the publish fails before step 8 and the page stays as it was. A visibility read that fails in step 9 fails the publish with the new page in place, and the next run checks again.

## Output contract

[src/schema.ts](src/schema.ts) defines every file as a strict zod schema that rejects unknown keys. The [web viewer](../../web/README.md) reads these files.

| Key in the blog bucket | Content | `Cache-Control` |
|---|---|---|
| `trips/<id>/data.json` | Trip, route, stays, events | `public, max-age=30` |
| `trips/<id>/live.json` | Status, latest event, statistics. The viewer polls it | `no-cache` |
| `trips/<id>/assets/<eventId>.jpg`, `.thumb.jpg` | Photos and video posters | One year, immutable |
| `trips/<id>/assets/<eventId>.m4a` | Voice notes | One year, immutable |
| `trips/<id>/assets/<eventId>.mp4` | Videos | One year, immutable |
| `trips/index.json` | Id, name, dates, status and latest event time of each visible trip | `public, max-age=30` |
| `atlas/data.json` | Homepage map: a 100-point route per trip, plus events outside any trip ("strays") | `public, max-age=30` |
| `atlas/assets/*` | Photos, voice notes, videos and video posters of strays | One year, immutable |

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
    "text": "Sound of rain", "coords": [-122.398112, 37.786201], "coordsFrom": "route",
    "asset": null, "replyTo": null,
    "media": { "kind": "audio", "src": "assets/6b22a9fe-….m4a", "durationSec": 10.7 },
    "transcript": "…"
  }, {
    "id": "c41f7a20-…", "type": "video", "t": "2026-06-26T17:40:05.200Z",
    "text": "Ferry leaving", "coords": [-122.3937, 37.7955],
    "asset": { "src": "assets/c41f7a20-….jpg", "thumb": "assets/c41f7a20-….thumb.jpg", "w": 1280, "h": 720 },
    "replyTo": null,
    "media": { "kind": "video", "src": "assets/c41f7a20-….mp4", "durationSec": 42.5, "w": 1280, "h": 720 }
  }]
}
```

- Coordinates are `[longitude, latitude]`.
- `trip.tzOffsetMin` is the trip's UTC offset in minutes as its `trip_start` recorded it, or `null` when unknown, for a client that shows times in the trip's local time. The schema makes it optional, so a page without it stays valid.
- `trip.summary` is the text of the trip's newest `trip_summary` by capture time, or `null`.
- `coordsFrom` is `"route"` when the event has no coordinates of its own and `coords` is the route's fix nearest its time, within 15 minutes. The key is left out for a place of the event's own, for an event without a place, and on pages published before it existed. A zone's decoy keeps it, and a place that a zone dropped has none. The viewer's [edit dialog](../../web/README.md#time-and-place) reads it.
- A place set by an edit is published like a captured one: it joins the route, and the zones mask or remove it.
- `asset` and `media` paths are relative to `trips/<id>/`.
- `media` and `transcript` are present only when the event has them, so pages published before they existed stay valid. The caption of a voice note or video is `text`, and `transcript` is the transcript the app made of its sound.
- A video's `asset` is its poster, or `null` when the clip has no cover art or its cover art cannot be decoded. Its `media.w` and `media.h` are the display size, after rotation.
- The trip list and the atlas carry `lastEventAt`, which the viewer uses to stop showing a silent trip as live.
- A stray `bot_reply` has `replyTo`, the `eventId` of the stray it answers, so that the homepage can hide the reply with its question. The key is left out when the atlas does not list the question, for every other stray, and in an atlas written before the key existed.
- `stats.events` counts every event in the trip, including location points. The `events` array holds only published types.
- A stay's `end` is the exact end Flink gave it; `durationMin` is rounded to the minute. A stay stored before the graph kept the exact end ends at `start` plus `durationMin`.

The page address is `/trips/<id>/`. A CloudFront function sends it to the viewer, which takes the trip id from the path.

### Voice notes and videos

[media.ts](src/media.ts) copies a voice note or video into a new MP4 with [mediabunny](https://mediabunny.dev/), pinned to one version. A voice note's copy holds its AAC track, and a video's holds its H.264 picture and AAC sound. Neither holds tags or timed metadata tracks, and their header dates are zero. Every file it writes must pass an allowlist of MP4 boxes before it is stored.

- A video's cover art keeps its own EXIF inside the upload, so it is re-encoded like a photo into `assets/<eventId>.jpg` and `.thumb.jpg`, and the event's `asset` points at it. When the cover art cannot be decoded, the video publishes without a poster, and the warning `video poster failed — video publishes without a poster` gives the reason in `err`. A poster that another pipeline version stored for the video is then deleted.
- The S3 object carries `v`, the pipeline version, and `d`, the duration. A video's object also carries `w` and `h`, and `pw` and `ph` when it has a poster, whose two JPEGs carry `v` as well. When the object's `v` equals `MEDIA_PIPELINE_VERSION`, a publish reuses the file and its poster without downloading the original. When a video's poster JPEGs are not both in the bucket with that `v`, the publish cleans the original again.
- A voice note or video whose file cannot be published keeps its caption and any transcript on the page, without `media`. The warning `media publish failed — event publishes without its file` names the event, the original's key and the reason in `err`.
- When a publish makes no new copy and the blog bucket holds a copy from another pipeline version, one whose metadata could not be read, or a video of the current version whose poster is incomplete, the publisher removes the files of other versions:
  - It deletes each poster JPEG whose own `v` is not current, then reads the file's metadata again and deletes the file if it is still not from the current version. The file goes last, so a removal cut short leaves it stale and the next publish finishes the removal. The warning `stale media removed` lists the keys it deleted.
  - Each delete sends the ETag of the read before it as `If-Match`. When S3 answers that the object's bytes changed since that read (412 `PreconditionFailed`), that another request wrote or deleted it during the delete (409 `ConditionalRequestConflict`), or that it is gone (404), the key stays out of `stale media removed`. For the file, the publisher then reads its metadata again, and a copy from another version that this read finds stays until the next publish.
  - The ETag is a hash of the object's bytes alone. A copy of the current version that another publish stores between the read and the delete, with the bytes of the old copy, has the same ETag, and S3 deletes it. This happens when a raised `MEDIA_PIPELINE_VERSION` left those bytes as they were. The next publish stores the copy again, because it finds the file missing or the video's poster incomplete.
  - A file of the current version stays, and the event publishes it, a video without its poster when the poster is incomplete. The warning then reads `media publish failed — event publishes the copy another publish stored`.
  - Any other failed read or delete fails the publish.
- A refusal, one of the `MediaRejected` rows in the table below, is recorded on the original in the assets bucket as the tag `wos-media-refused`, whose value is the `MEDIA_PIPELINE_VERSION` that refused the file:
  - A publish reads the original's tags before the original. For a file this version refused, it reads nothing more and logs `media refused earlier — event publishes without its file` at info level, so the warning appears once for each file and version.
  - The tag is added to the original's other tags. When it cannot be written, the warning `media refusal not recorded — the next publish reads the file again` gives the reason in `err`, and the publish goes on as before.
  - A failure that is not a refusal, such as an S3 error or a box outside the allowlist, records nothing.
  - A raised `MEDIA_PIPELINE_VERSION` reads every refused file again. `/v1/produce` replaces the original and its tags when the event is sent again with the file as a multipart part, and keeps a file already attached through an upload link, tag included. To read one file again, for example after raising `MAX_MEDIA_BYTES`, or to see a reason whose warning has left the logs, delete its tags and publish the trip: `aws s3api delete-object-tagging --bucket <assets bucket> --key <s3Key>`. The bucket name is the `AssetsBucketName` output of WosCoreStack.

| `err` | Cause | What to do |
|---|---|---|
| `the event has no file` | The event arrived without an attachment | Nothing on the server can add one. To publish the recording, send it again as a new event and delete this one |
| `MediaRejected: the original is … bytes, over the limit of …` | The original is over `MAX_MEDIA_BYTES`, 100 MB. A clip the app sends with Media quality set to Optimized stays under it | Set Media quality to Optimized, send the clip again and delete this event |
| `MediaRejected: cannot copy the video track (hvc1, …)` | The picture is HEVC. With Media quality set to Original the app sends a clip as recorded, and iPhones record HEVC under Settings → Camera → Formats → High Efficiency | Set Media quality to Optimized, which converts each clip to H.264, send the clip again and delete this event |
| Another `MediaRejected` message, such as `unreadable file`, `no video track`, `cannot copy the audio track` or `the audio track carries a name` | The cleaner cannot copy the file: an unknown container, a sound other than AAC, or a named track | Download the original through MCP `get_event` with an owner token and check it with `exiftool` |
| `NoSuchKey`, `NotFound` or another S3 error | The original named in `s3Key` is missing from the assets bucket, or S3 failed | Check that the key exists. After an S3 failure, publish the trip again |
| `Error: cleaned file holds boxes outside the allowlist: …` | mediabunny wrote a box the allowlist does not name, usually after an upgrade | Keep the pinned version, or review the box and add it to the allowlist in media.ts with a test |

To send a clip again, pick it from the library in the app. Photos does not keep a clip recorded in the app, so save its original to Photos first: MCP `get_event` gives an owner token a link to it.

#### After a change to the cleaner

A republished file keeps its key, and CloudFront and browsers cache it for up to a year. A fix to the cleaner reaches the public files in three steps:

1. Raise `MEDIA_PIPELINE_VERSION` in [media.ts](src/media.ts) and deploy the publishers (`backend-deploy.yml`).
2. Run `just publish --trip <id>` for each trip in `trips/index.json`, then `just publish --atlas` for the homepage strays. Every file is cleaned again, files the old cleaner refused included, and the old copy of a file the new cleaner refuses is deleted.
3. Remove the old copies from CloudFront:

   ```bash
   DIST=$(aws cloudformation describe-stacks --stack-name WosWebStack \
     --query "Stacks[0].Outputs[?OutputKey=='DistributionId'].OutputValue" --output text)
   aws cloudfront create-invalidation --distribution-id "$DIST" --paths '/trips/*' '/atlas/assets/*'
   ```

A browser that fetched a file before keeps its copy until the year runs out. Nothing on the server can clear it.

### Concurrent writes to the trip list and the atlas

`trips/index.json` and `atlas/data.json` list every visible trip, so publishes of different trips, the live-publisher's strays, `just publish --atlas` and the API's `DELETE /v1/trips/{tripId}` change the same files.

- Each write sends the ETag of its read as `If-Match` ([src/updateJson.ts](src/updateJson.ts)). When another write came first, the file is read and changed again. A publish that started before another trip was taken down therefore keeps that trip off the list.
- A takedown hides the trip in the ledger before it changes any file. A publish of the same trip that is writing at that moment finds it hidden after its last write, and takes it down again.
- `just publish --atlas` loads every trip before it writes the map. It asks the ledger again at the write, so a trip taken down in the meantime stays off the map. An entry that a publish added or changed in the meantime stays as that publish wrote it, with the privacy zones it read when it began. After adding a zone, publish each trip it covers again.
- After three lost writes the publish fails. Lambda runs a Kafka batch and an asynchronous publish again. `just publish` prints the error, and you run it again.

## What friends never see

| Hidden | How |
|---|---|
| Coordinates inside privacy zones | Dropped or masked by [scrub.ts](src/scrub.ts), using the rules in [shared](../shared/README.md#privacy-zones). The text of the event is kept |
| Stays within 250 m of a zone | Treated as inside it |
| Deleted events | Left out, and their photos, voice notes, videos and video posters removed from the bucket. CloudFront keeps its copies until the live-publisher clears them, which it does for every `event_delete` ([live-publisher](../live-publisher/README.md#files-of-a-deleted-event)) |
| Bot replies to a deleted question | Left out with the question, on trip pages and among the homepage strays |
| The question of a stray reply that the homepage does not list, such as one in a trip | The atlas names a reply's question only when it lists both |
| Deleted trips | Taken down like a hidden trip, and left out of an atlas rebuild, also when it lists trips from the archive. The live-publisher also clears `/trips/<id>/*` from CloudFront |
| Stays around a deleted event with coordinates | Left out: the stay's place was computed from that event |
| A trip started with "Publish while live" off | Held: no files, and no entry in the trip list or the atlas, until `trip_end` or `POST /v1/trips/{tripId}/publish`. Its rule is `isHeld` in [shared](../shared/README.md) |
| A trip whose `trip_start` has not arrived, which can still hold it | The live-publisher waits for the `trip_start`. `just publish --atlas` leaves the trip out and logs `atlas rebuild skipped a trip without a trip_start`, unless `trips/index.json` lists it, which means it has been published. The rule is `tripStartStored` in [shared](../shared/README.md) |
| Location points, sensor readings, Bluetooth, `llm_exchange` | Absent from `PUBLISHED_EVENT_TYPES` |
| GPS and camera details in photos and video posters | Re-encoding discards all metadata, after applying the rotation |
| Location, device details and dates in voice notes and videos | Copying the sound and picture into a new file leaves them behind, timed location tracks included |
| Device details, S3 keys, MIME types | Rejected by the strict schema |

`PUBLISHED_EVENT_TYPES`, in [shared](../shared/src/strays.ts), is `note`, `photo`, `audio`, `video`, `workout`, `bot_reply`, `trip_start`, `trip_end`, `trip_summary`, `trip_pause` and `trip_resume`. Adding a type exposes it on every existing trip at its next publish, and among the strays that the homepage and the [MCP server](../mcp/README.md#events-outside-every-trip) show.

## Configuration

Set in [infra/lib/web-stack.ts](../../infra/lib/web-stack.ts). For the CLI, export them yourself.

| Variable | Required | Meaning |
|---|---|---|
| `WOS_WEB_BUCKET` | Yes | Blog bucket |
| `WOS_ASSETS_BUCKET` | Yes | Original photos, voice notes and videos |
| `WOS_ZONES_TABLE` | Yes | Privacy zones table |
| `WOS_LEDGER_TABLE` | Lambda | Visibility, holds, stored `trip_start`s, edits and deletes. Without it the CLI publishes hidden and held trips too, lists trips on the map ahead of their `trip_start`, and sees only the edits and deletes the graph has |
| `WOS_ARCHIVE_BUCKET` | This or a graph | Event archive |
| `WOS_GRAPH_SECRET_ARN` | This, the next row, or the archive | Secret with the AuraDB address and credentials (Lambda) |
| `WOS_GRAPH_URI`, `WOS_GRAPH_USER`, `WOS_GRAPH_PASSWORD` | | Direct graph connection (CLI) |
| `WOS_GRAPH_MODE` | No | `aura` (default) or `neptune`. Neptune also needs `WOS_NEPTUNE_ENDPOINT`, which the stack does not pass, so in that mode the deployed functions read the archive |
| `WOS_WEB_URL` | No | Site address the CLI prints after publishing |

## Tests

```bash
npm test --workspace services/publisher
```

- [test/golden.int.test.ts](test/golden.int.test.ts) publishes a trip from a Neo4j container, compares the places marked `coordsFrom` with those of the archive source, and reads the question of each bot reply from the graph's trip and stray queries, with and without the `REPLIES_TO` edge. An event with two anchors and a reply with two edges to its question come back once. Random trips, whose edits and deletes the graph has only in part, give with the ledger's laid over them what the graph gives once it has them all. It needs Docker or `WOS_GRAPH_URI`.
- [test/overlay.test.ts](test/overlay.test.ts) makes the same comparison for 400 random trips and as many sets of strays, built from envelopes, after each number of applied edits and deletes. [test/randomTrips.ts](test/randomTrips.ts) makes them.
- [test/compare.test.ts](test/compare.test.ts) gives the graph and the archive different events of a trip, or of the homepage strays, and expects the source that has all of them.
- [test/archiveStays.test.ts](test/archiveStays.test.ts) rebuilds a page from the archive and expects the stays it had, without one around a deleted fix or inside a new privacy zone.
- [test/assets.exif.test.ts](test/assets.exif.test.ts) writes GPS and camera tags into a photo and checks that they are gone afterwards. It needs `exiftool` (`brew install exiftool`).
- [test/media.exif.test.ts](test/media.exif.test.ts) does the same for voice notes and videos, including the timed location track of an iPhone clip, and for a video whose cover art carries a place and a camera: neither its poster nor its stored copy keeps them. It also needs `exiftool`. Its sample files and the scripts that made them are in [test/fixtures](test/fixtures/README.md).
- [src/scrub.ts](src/scrub.ts) and [src/media.ts](src/media.ts) must keep 100% branch coverage.

`sharp`, the image library, ships native binaries. [infra/lib/bundling.ts](../../infra/lib/bundling.ts) installs the linux-x64 build for Lambda, including when you bundle on a Mac.
