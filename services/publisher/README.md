# Final-pass publisher (`services/publisher`)

This package (`@wos/publisher`) turns one trip's raw captured events into the static files that make up its public web page: a `data.json` the trip viewer renders, a `live.json` status file, and privacy-safe photos. It is the "final pass": you invoke it on demand — `just publish --trip <id>` from a laptop, or the deployed Lambda function with `{"tripId": "..."}` — and it rebuilds everything for that trip from scratch, overwriting whatever was published before. It is also a library: the [live-publisher](../live-publisher/README.md) imports the same `publishTrip` core and re-runs it automatically while a trip is in progress, so the live page and the final page can never drift.

A published trip page has no server behind it. Publishing means writing JSON and JPEG files into a private S3 bucket (the "blog bucket") that Amazon CloudFront, a CDN, serves to friends. Republishing a trip — for example after adding a privacy zone — is the same command again; every file is overwritten.

**Production status:** deployed and integration-tested, but not yet exercised in production — no real trip has been published, and the publisher Lambda has never been invoked in the live account.

## How it fits

The interface, at a glance:

- **Consumes**: the trip graph (Neo4j, read with Cypher queries) as the primary source of a trip's route, stays, and events; the S3 event archive (`WOS_ARCHIVE_BUCKET`) as a fallback that rebuilds the same snapshot from raw event envelopes; the privacy-zones DynamoDB table (`WOS_ZONES_TABLE`); and photo originals from the assets bucket (`WOS_ASSETS_BUCKET`).
- **Produces**, per trip under `trips/<tripId>/` in the blog bucket (`WOS_WEB_BUCKET`):

| Key | Content | Cache-Control |
|---|---|---|
| `data.json` | The whole trip: route, stays, events, stats | `public, max-age=30` |
| `live.json` | Status, head event, stats — the file the viewer polls | `no-cache` |
| `assets/<eventId>.jpg` | 1600 px web JPEG, EXIF stripped | `public, max-age=31536000, immutable` |
| `assets/<eventId>.thumb.jpg` | 320 px thumbnail, EXIF stripped | `public, max-age=31536000, immutable` |

  It also maintains one bucket-wide file, `trips/index.json` (Cache-Control
  `public, max-age=30`): the trip listing the viewer's footer switcher reads.
  Every publish upserts this trip's `{id, name, startedAt, endedAt, status}`
  entry, newest trip first ([src/tripsIndex.ts](src/tripsIndex.ts)).

- **Triggered by**: a manual Lambda invoke or the CLI — there is no schedule and no Kafka trigger here (that is the live-publisher's job).

Commands:

```bash
cd services/publisher && npm test    # vitest; see test notes below
npm run typecheck                    # tsc --noEmit

just publish --trip <tripId>                 # from the repo root; graph primary, archive fallback
just publish --trip <tripId> --from-archive  # skip the graph entirely
aws lambda invoke --function-name <WosWebStack PublisherFn> \
  --cli-binary-format raw-in-base64-out \
  --payload '{"tripId":"<id>"}' out.json     # the deployed equivalent
```

The CLI ([tools/src/publish.ts](../../tools/src/publish.ts)) and the Lambda entry point ([src/handler.ts](src/handler.ts)) are thin wrappers over the same `publishTrip` function; both need AWS credentials and the environment variables listed below. Deployment is [infra/lib/web-stack.ts](../../infra/lib/web-stack.ts), which also configures the CloudFront cache behaviors that mirror the Cache-Control values above.

## What a publish does

`publishTrip` in [src/core.ts](src/core.ts) runs six steps:

1. **Load the trip snapshot.** [src/source.ts](src/source.ts) defines a provider-agnostic `TripSnapshot` and two ways to build one: from the graph, or from the S3 archive by listing `events/`, reading every archived envelope, and keeping the trip's. A fallback wrapper tries the graph first and falls back to the archive on any failure, so publishing works even with the graph paused (a deliberate cost lever, PRD §16.7).
2. **Load privacy zones — fresh, every time.** Zones come from the server-side DynamoDB copy, never a cache, so a zone added today retroactively scrubs points captured last month. Both entry points refuse to start without `WOS_ZONES_TABLE`; the scrub is mandatory.
3. **Scrub, then simplify.** Zone scrubbing ([src/scrub.ts](src/scrub.ts)) runs before route simplification ([src/route.ts](src/route.ts)), so a point inside a zone can never influence which points survive. The route is decimated to at most 2,000 points and all coordinates are rounded to 6 decimals (about 0.1 m).
4. **Re-encode photos.** Every photo event's original is pulled from the assets bucket and re-encoded with sharp (a Node.js image-processing library): a 1600 px long-edge web JPEG plus a 320 px thumbnail ([src/assets.ts](src/assets.ts)). One corrupt or missing photo logs a warning and publishes the event with `asset: null` — it never sinks the page.
5. **Write the files.** `data.json` and `live.json` are overwritten with the Cache-Control values above. The whole operation is idempotent: re-running it replaces the same keys with the same content.
6. **Upsert the trip listing.** The trip's `{id, name, startedAt, endedAt, status}` entry is added to (or refreshed in) the bucket-wide `trips/index.json` ([src/tripsIndex.ts](src/tripsIndex.ts)). The write is skipped when the stored entry is already identical, which keeps a redelivered Kafka batch on the live path a true no-op. A corrupt or foreign index never blocks a publish: valid entries are salvaged one by one, and a dropped entry reappears on that trip's next publish.

A trip with zero publishable events refuses to publish (the core throws) rather than writing an empty page.

### The output contract

[src/schema.ts](src/schema.ts) defines `data.json`, `live.json`, and the `trips/index.json` entry as zod schemas (zod is a TypeScript library that validates data at runtime). They are strict: unknown keys are rejected, which is how device metadata is structurally kept off friend-facing pages — and `trips/index.json` is the one file that spans every trip, so a leak there would show on every page. A trimmed real example:

```json
{
  "trip": {
    "id": "0cd83122-38c8-8e2b-9c87-2b5f7a6cde3b",
    "name": "SF · Jun 2026",
    "startedAt": "2026-06-26T16:30:00.000Z",
    "endedAt": "2026-06-26T19:09:14.931Z",
    "summary": "One long day on foot from Moscone to the piers and back…",
    "status": "archived",
    "stats": { "km": 5.4, "days": 1, "events": 215 }
  },
  "route": { "type": "LineString", "coordinates": [[-122.402127, 37.783326], [-122.401878, 37.78343]] },
  "stays": [
    { "coords": [-122.3905, 37.7925], "start": "2026-06-26T16:49:35.594Z",
      "end": "2026-06-26T17:04:35.594Z", "durationMin": 15 }
  ],
  "events": [
    { "id": "53fcfa39-…", "type": "photo", "t": "2026-06-26T16:34:00.100Z",
      "text": "Badge pickup at Moscone…", "coords": [-122.399972, 37.785035],
      "asset": { "src": "assets/53fcfa39-….jpg", "thumb": "assets/53fcfa39-….thumb.jpg", "w": 1600, "h": 1200 },
      "replyTo": null }
  ]
}
```

Coordinates are `[longitude, latitude]` (GeoJSON order). `asset.src` and `asset.thumb` are relative to the trip's own `trips/<tripId>/` directory. `stats.events` counts every event in the trip, raw location ticks included — it is a "how much data" number — while the `events` array carries only the whitelisted content events.

Only the event types in `PUBLISHED_EVENT_TYPES` publish: `note`, `photo`, `audio`, `workout`, `bot_reply`, `trip_start`, `trip_end`, `trip_summary`, `trip_pause`, `trip_resume`. (`workout`, `trip_pause`, and `trip_resume` are reserved — the publisher handles them but no client emits them yet.)

## What friends never see

- **Non-whitelisted event types.** Raw location ticks, sensor snapshots, bluetooth sightings, video, and `llm_exchange` never publish. Excluding `llm_exchange` is a deliberate privacy decision: notes to the on-device LLM are the owner's internal deliberation, not public trip narrative. Adding any type to the whitelist retroactively exposes it on every already-published trip's next republish, so additions are treated as privacy decisions ([src/schema.ts](src/schema.ts)).
- **Coordinates inside privacy zones.** A zone without a mask target drops in-zone points entirely — the gap in the route is intentional. A zone with a mask target relocates in-zone points to a location the owner is happy to claim publicly. Drop wins over mask when zones overlap, and a point exactly on the boundary counts as inside: the scrub errs private. Event text always survives; only the coordinates go to `null` or the mask point. The verdict logic is shared with the other friend-facing services in [services/shared/src/zones.ts](../shared/src/zones.ts), and [src/scrub.ts](src/scrub.ts) carries a CI-blocking 100% branch-coverage gate ([vitest.config.ts](vitest.config.ts)).
- **EXIF metadata.** EXIF is the metadata block cameras embed in JPEGs — GPS coordinates, device make, model, and serial number. sharp discards all metadata on re-encode unless `.withMetadata()` is requested, which this pipeline never does; that single fact is the strip. `.rotate()` bakes the EXIF orientation into pixels first, so photos still display the right way up.
- **Device metadata generally.** The published event shape has exactly seven fields (`id`, `type`, `t`, `text`, `coords`, `asset`, `replyTo`); the strict schema rejects anything else, so fields like S3 keys, MIME types, and device identifiers cannot leak by accident.

### How the EXIF test proves the strip

[test/assets.exif.test.ts](test/assets.exif.test.ts) shells out to real exiftool (the standard command-line EXIF reader/writer). It first *stamps* GPS coordinates and `Make=Apple` / `Model=iPhone 12 Pro` onto a generated fixture JPEG and asserts they are present — so the test proves the strip, not an accidentally clean input — then runs the pipeline and asserts both output variants carry zero GPS tags and no make, model, or serial. It also proves orientation is honored before the tag disappears.

## Test notes

- Most of the suite runs with no external dependencies (`npm test`).
- [test/golden.int.test.ts](test/golden.int.test.ts) seeds a real Neo4j via a testcontainer (a throwaway Docker container started by the test), pushes events through the graph-writer, publishes, and validates the output against the schema. It skips itself when Docker is not running; set `WOS_GRAPH_URI` to run it against an external Neo4j instead.
- [test/assets.exif.test.ts](test/assets.exif.test.ts) needs `exiftool` on the PATH (`brew install exiftool`) and skips itself when it is missing — see Known issues.

## Configuration

| Variable | Required | Meaning |
|---|---|---|
| `WOS_WEB_BUCKET` | yes | Blog bucket the files are written to. |
| `WOS_ASSETS_BUCKET` | yes | Bucket holding photo originals. |
| `WOS_ZONES_TABLE` | yes | DynamoDB table with the server-side privacy-zone copy; publishing refuses to start without it. |
| `WOS_ARCHIVE_BUCKET` | one of these two | S3 event archive — the graph-free fallback source. |
| `WOS_GRAPH_URI` / `WOS_GRAPH_USER` / `WOS_GRAPH_PASSWORD` | one of these two | Direct graph connection for local runs. |
| `WOS_GRAPH_SECRET_ARN` | Lambda only | Secrets Manager ARN resolved into the three graph variables at cold start, so credential rotation needs no redeploy. |
| `WOS_GRAPH_MODE` | no | `aura` (default, full Cypher) or `neptune`. In neptune mode the deployed publishers currently run archive-only — the graph stack exports the Neptune endpoint, but [infra/lib/web-stack.ts](../../infra/lib/web-stack.ts) does not wire it into their environment yet. |
| `WOS_WEB_URL` | CLI only | CloudFront domain, used to print the public URL after a publish. |

## Known issues

- **Resolved (July 2026): `trips/<tripId>/` URLs returned an S3 error document.** The publisher writes no per-trip `index.html`, so nothing used to serve at the path the iOS app's Blog tab linked to. Two fixes closed it: the app now builds `?trip=trips/<tripId>` links ([BlogURL.swift](../../app/BasicEventProducer/Features/Blog/BlogURL.swift)), and a CloudFront function rewrites path-style `/trips/<tripId>/` requests to the viewer, which reads the trip id from the path ([infra/lib/web-stack.ts](../../infra/lib/web-stack.ts)). There is still no per-trip `index.html`, and none is needed.
- **Resolved (July 2026): the EXIF-strip proof used to skip silently in CI.** No workflow installed exiftool, so [test/assets.exif.test.ts](test/assets.exif.test.ts) self-skipped there. The backend CI workflow now installs `libimage-exiftool-perl` before running tests ([.github/workflows/backend-ci.yml](../../.github/workflows/backend-ci.yml)), so the strip is proven on every backend CI run, as PRD §15 calls for.

## Future work

Two owner-control features around this publisher are written up as plans — proposals only, no code behind either:

- [docs/PUBLISH_TRIGGER_PLAN.md](../../docs/PUBLISH_TRIGGER_PLAN.md) — an owner-only `POST /v1/trips/{tripId}/publish` API route that invokes this Lambda asynchronously, so the final pass can be fired from the phone instead of a laptop.
- [docs/UNPUBLISH_PLAN.md](../../docs/UNPUBLISH_PLAN.md) — trip takedown: a ledger-backed `visibility` flag this publisher would honor by refusing to republish hidden trips and deleting their files from the blog bucket.

## Where to look next

- [services/live-publisher](../live-publisher/README.md) — the Kafka-triggered consumer that re-runs this core during a live trip.
- [web/](../../web/README.md) — the trip viewer that renders `data.json`.
- [infra/lib/web-stack.ts](../../infra/lib/web-stack.ts) — the Lambda, bucket, and CloudFront wiring; [infra/lib/bundling.ts](../../infra/lib/bundling.ts) — how sharp's native binaries are pinned to the Lambda platform.
- [docs/PRD.md](../../docs/PRD.md) §9.2 — the final-pass spec. Diagram index: [docs/diagrams](../../docs/diagrams/README.md).
