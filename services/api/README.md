# API

The HTTP API the iPhone app talks to. Seven Lambda functions behind one API Gateway accept captured events, sign upload links for large attachments, serve bot replies, store privacy zones, start and stop the Flink job, list trips and read single events for the owner, and publish or take down trip pages. An eighth checks Kafka and the graph on a schedule.

![The API stack: API Gateway, seven Lambda functions, and the stores they use](../../docs/diagrams/stack-api.svg)

## Entry points

Each file in [src/](src/) exports `handler`, plus a `create…Handler(deps)` factory that tests call with fakes. Routes and permissions are in [infra/lib/api-stack.ts](../../infra/lib/api-stack.ts).

| Route | File | Reads and writes |
|---|---|---|
| `POST /v1/produce` | [produce.ts](src/produce.ts) | Reads and writes the assets bucket, writes the ledger table and `wos.events.v1` |
| `POST /v1/uploads` | [uploads.ts](src/uploads.ts) | Signs a link that writes one object under `uploads/` in the assets bucket |
| `GET /v1/consume` | [consume.ts](src/consume.ts) | Reads the inbox table, and the ledger table to leave out replies that were deleted |
| `GET`, `PUT /v1/privacy-zones` | [zones.ts](src/zones.ts) | Reads and writes the zones table |
| `GET`, `POST /v1/live` | [live.ts](src/live.ts) | Reads, starts and stops the Flink application |
| `GET /v1/trips` | [trips.ts](src/trips.ts) | Scans the ledger table for every trip's row |
| `GET /v1/trips/{tripId}` | [trips.ts](src/trips.ts) | Reads the trip's ledger row |
| `POST /v1/trips/{tripId}/publish` | [trips.ts](src/trips.ts) | Writes the trip's ledger row, invokes the publisher Lambda |
| `DELETE /v1/trips/{tripId}` | [trips.ts](src/trips.ts) | Writes the ledger row, deletes from the blog bucket, invalidates CloudFront |
| `GET /v1/events/{eventId}` | [trips.ts](src/trips.ts) | Reads the event's ledger rows and its archived envelope |
| `GET /v1/health` | [health.ts](src/health.ts) | Reads the last dependency check from the ledger table |
| Every 30 minutes | [dependencies.ts](src/dependencies.ts) | Connects to Kafka and the graph, lists the Kafka triggers, writes the result to the ledger table |

The base URL is `https://api.travel.michaelwheeler.ai`, or the `ApiUrl` output of `WosApiStack`.

## Authentication

Send `Authorization: Bearer <token>`. Every route except `/v1/health` needs a token with the `owner` role. A missing or invalid token gets `401`, and a friend token gets `403`. `/v1/consume` also accepts `?token=`.

Token hashes live in the SSM parameter `/wos/tokens`, cached for five minutes per container, so a revoked token can work for up to five minutes. Create one with `just mint-token`.

The app shows `4xx` messages to the user word for word. Write them for that reader.

Browsers may call the API from the site's own domain, which owner mode on the homepage and the trip pages needs. The allowed origin is `domainName` in [config.ts](../../infra/lib/config.ts).

## Producing events

`POST /v1/produce` takes `multipart/form-data` in one of two forms:

| Part | Content | Response |
|---|---|---|
| `event` | One JSON event, plus at most one file part under any name | `202 {eventId, duplicate, seq}` |
| `events` | A JSON array, without file parts | `202 {accepted, duplicates}` |

An event id in upper case and the same id in lower case name one event. The API stores it in [lower case](../shared/README.md#event-ids), which is also how the answer spells `eventId`.

Send the JSON as a plain field. A part with a file name counts as the file, and `FormData` gives a `Blob` one, so an event sent as a `Blob` gets `400`.

```bash
curl -sS https://api.travel.michaelwheeler.ai/v1/produce \
  -H "Authorization: Bearer $WOS_TOKEN" \
  -F 'event={"schema":1,"eventId":"7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f","type":"photo","createdAt":"2026-06-03T20:26:33.187Z","tzOffsetMin":-420,"tripId":"sf-ai-week-2026","text":"Golden hour at the pier","meta":{"lat":37.8086,"lon":-122.4098}}' \
  -F 'attachment=@pier.jpg;type=image/jpeg'
```

The handler rejects a file part over 4 MB with `413`, which keeps the request under API Gateway's and Lambda's payload limits. The rest takes four steps, and a [batch](#batches) finishes each one for all of its events before it begins the next:

1. **Check.** Converts the event to the [canonical envelope](../shared/README.md#the-canonical-envelope) with `normalizeEnvelope`, which also accepts the v0.1.0 app's shape, and checks an [edit or delete](#editing-and-deleting-an-event) against its target and an [attachment](#attachments) against its limits. Everything that can refuse an event is here.
2. **Attach.** Stores the file at `assets/<eventId>/attachment.<ext>` and records `s3Key`, `mime` and `bytes` in `meta`.
3. **Store.** Stamps `seq` (a ULID) and `receivedAt`, and inserts the ledger row `EV#<eventId>` with status `received`, only if it is absent. Then it updates the trip's ledger row for `trip_start`, `trip_end`, `trip_summary` and [`trip_delete`](#deleting-a-trip). A repeated `trip_start` changes nothing that is already set. A `trip_start` with `meta.publishWhileLive: false` also stores that flag, which holds the trip's page until `trip_end` stores `endedAt` (PRD §9.3).
4. **Send.** Produces to `wos.events.v1`, keyed by trip id, and marks the row `produced`.

Each record carries the API Gateway request id in the `wos-request-id` header, which API Gateway also returns to the app in the `apigw-requestid` response header. The handler logs a `request` line with every event id of the request before the first step, then one `accepted` line per event, or `rejected` with the status and the message the app shows. Every line carries `requestId`. [OBSERVABILITY.md](../../docs/OBSERVABILITY.md#following-one-event) lists the fields.

### Batches

The events of an `events` array are accepted or refused together. The answer to a refused batch is the status and message of the first event that fails its checks, and it does not say which event that is. The app sends the events of a refused batch again one at a time to find it.

| Answer | What the batch leaves behind |
|---|---|
| `400`, `409`, `413`, `415` | Nothing: no ledger row, no moved file, no Kafka record. When an uploaded file disappears between its check and its move, the `409` can come after other files of the batch have moved, and the next attempt finds them at their permanent keys |
| `500` | Possibly moved files and ledger rows with status `received`. Sending the batch again completes them |

- An event may build on one ahead of it in the array. An edit or delete finds its target there, a new time is checked against a `trip_start` or `trip_end` there, and a v0.1.0 event joins the trip that a `trip_start` there made active.
- A v0.1.0 event names no trip, and the ledger learns of a `trip_start` in the batch only after the checks. An edit that gives such an event a new time in the same batch is therefore checked against the trip that was active before the batch.
- The events share one `receivedAt`, and their `seq` values follow the order of the array.

### Retries and duplicates

The app keeps an event in its outbox until it gets a `202`, so retries are normal.

| Ledger row on retry | Result |
|---|---|
| `produced` | `202` with `duplicate: true` and the original `seq`. Nothing goes to Kafka |
| `received` (the first attempt failed before Kafka) | The event is produced with its original `seq` and `receivedAt`, and a v0.1.0 event under the trip that was active at the first attempt |

### Editing and deleting an event

Both are events, so they are archived and replayed like any other:

```json
{ "type": "event_edit",   "text": "Corrected caption", "meta": { "targetEventId": "7c1d2e3f-…" }, "…": "…" }
{ "type": "event_edit",   "text": null,
  "meta": { "targetEventId": "7c1d2e3f-…", "newCreatedAt": "2026-07-11T14:09:30.000Z",
            "place": { "lat": 42.35986, "lon": -71.04878 } }, "…": "…" }
{ "type": "event_delete", "text": null,                "meta": { "targetEventId": "7c1d2e3f-…" }, "…": "…" }
```

The handler checks that the target's type allows each change, files the event under the target's trip, and stores the result in the ledger before it goes to Kafka. The publishers read the edits and deletes from there on every run, and the MCP server reads the deletes within about a minute, without waiting for the graph. The `EV#` row of every event keeps its `createdAt` and whether it came with coordinates (`located`) as received, whatever later edits change. A delete stores both with itself, which decides [the stays that go with the event](../shared/README.md#stays-and-deleted-location-points). [shared](../shared/README.md#edits-and-deletes) lists the rules.

| Request | Response |
|---|---|
| The target's type does not allow the change, or a trip's name is cleared | `400` with the reason, such as `a trip_start event cannot be moved` or `a location event needs a place` |
| `meta.newCreatedAt` more than five minutes after receipt | `400`: `meta.newCreatedAt is more than five minutes in the future` |
| `meta.newCreatedAt` outside the trip of a known target | `400`, naming the trip's start or end: `meta.newCreatedAt is before the trip, which started at <ISO>` or `… after the trip, which ended at <ISO>` |
| The target has not arrived yet | `202`. The change applies when it does |

### Reading an event

**`GET /v1/events/{eventId}`** returns an event's current text, time and place. It has two readers:

- the website's editor, because the homepage atlas keeps only the first 200 characters of a stray's text
- the app, because the event may have been changed on the website: its event screen, and its import of a workout's route

```json
{ "eventId": "7c1d2e3f-…", "tripId": null, "type": "note", "text": "The whole note, as last edited",
  "createdAt": "2026-07-04T16:00:00.000Z", "place": { "lat": 37.795, "lon": -122.393 },
  "edited": true, "deleted": false }
```

| Field | Value |
|---|---|
| `text` | The newest edit's, else the archived envelope's. Null for an event without text |
| `createdAt` | The newest edit's time, else the captured one, in UTC |
| `place` | The newest edit's, else the archived envelope's coordinates. Null for an event without a place |
| `edited` | `true` when `text` comes from an edit |

The edits come from the event's revision row in the ledger, the captured time from its `EV#` row, and the archived envelope from the key in `s3EventKey` on that row. A row that `just replay --reset` wrote after the ledger was lost holds nothing of the event, and the envelope then gives its type, trip and time too. Both rows are read with a consistent read, so an edit accepted a moment earlier shows. The id in the path may be in upper or lower case. A revision counts where readers apply it (shared `reviseEnvelope`): a text edit of a type whose text can change, other than a blank trip name, a move of a type that can move, and a delete of a type that can be deleted.

| Case | Response |
|---|---|
| A deleted event | `200` with `text: null`, `place: null` and `deleted: true` |
| No `EV#` row | `404 no event <id>` |
| The archiver has not stored the event yet | `409 not archived yet`. Asking again a few seconds later works |
| The same, with an edited text | `200`, without `place` unless an edit set it |
| The archived envelope cannot be read | `500 internal error`. When an edit set the text and only the place is missing, `200` without `place` |
| The event's trip was deleted | `410 this trip was deleted` |

The response carries these eight fields alone. The coordinates are all it holds of the archived `meta`, so no device metadata leaves the archive.

### Deleting a trip

`trip_delete` removes a whole trip from the graph, the published pages, the homepage atlas and the MCP server. It is an event, so it goes alone or in an `events` batch and is archived and replayed:

```json
{ "schema": 1, "eventId": "3f9a…", "type": "trip_delete", "createdAt": "2026-07-09T10:00:00Z", "tzOffsetMin": null,
  "tripId": "sf-ai-week-2026", "streamSessionId": null, "text": null, "meta": {} }
```

Before the event goes to Kafka, the handler sets the tombstone `deletedAt` on the trip's ledger row together with `visibility: hidden`, and removes `ACTIVE/TRIP` when it names the trip. A repeat keeps the first `deletedAt`.

| Request | Response |
|---|---|
| No `tripId`, any `text`, a non-empty `meta`, or a file | `400` with the reason |
| A trip the ledger has not seen, or a trip that is still live | `202`. Keeping a live trip from being deleted is left to the clients |
| A repeat | `202` with `duplicate: true` |

- Events of the trip that arrive later are accepted and archived, and every consumer ignores them. A late `trip_start` leaves the trip inactive. The app stops sending a trip's events once [`GET /v1/trips/{tripId}`](#listing-trips) answers `410`.
- `POST /v1/trips/{tripId}/publish` answers `410` from then on.
- The page comes down when the live-publisher receives the `trip_delete`, which the graph-writer forwards before it touches the graph, so also while the graph is unreachable. The graph-writer then removes the trip from the graph. If the graph stays unreachable through its retries, the `trip_delete` goes to the dead-letter queue, and a replay that covers it once the graph is back removes the trip ([GETTING_STARTED.md](../../docs/GETTING_STARTED.md) §18.5).
- The archive and the uploaded originals keep the trip, and no route undoes the delete.

### Attachments

An event carries at most one file, sent in one of two ways. Both leave the file at `assets/<eventId>/attachment.<ext>` with `s3Key`, `mime` and `bytes` in `meta`.

| Way | Size | Request |
|---|---|---|
| File part | Up to 4 MB | A second part of the produce request, under any name |
| Upload reference | Up to the cap for its type | `PUT` the file to an [upload link](#upload-links), then post the event with `"attachment": {"uploadKey": "uploads/<eventId>/attachment.<ext>"}` and no file part |

```bash
curl -sS https://api.travel.michaelwheeler.ai/v1/produce \
  -H "Authorization: Bearer $WOS_TOKEN" \
  -F 'event={"schema":1,"eventId":"7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f","type":"video","createdAt":"2026-12-22T08:10:00.000Z","tzOffsetMin":-300,"tripId":"sf-ai-week-2026","text":"Harbor at dusk","meta":{"durationSeconds":21.4},"attachment":{"uploadKey":"uploads/7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f/attachment.mp4"}}'
```

For a reference the handler:

1. checks that `uploadKey` is the key `/v1/uploads` gives for this `eventId`, before any call to S3
2. looks for a file at the permanent key, and uses it when there is one
3. otherwise reads the size and type of the uploaded object and checks them against the [accepted list](#upload-links)
4. copies the object to the permanent key, unless step 2 found one, and deletes the uploaded copy

Steps 1 to 3 are part of the check, so step 4 runs only when every event of the request is accepted.

| Response | When |
|---|---|
| `400` | `uploadKey` belongs to another event, or the request carries both a file part and a reference |
| `409 {"error": "…", "code": "upload_missing"}` | Neither key holds a file. Ask for a new link and upload again |
| `413`, `415` | The uploaded object is over the cap for its type, or its type does not match the list or the key |

- **Retries.** A request repeated after the copy, or one that overlaps an earlier request for the same event that copies first, finds the file at the permanent key, deletes any uploaded copy still under `uploads/`, and continues, so it leaves the bucket as the first request would have. A file at the permanent key stays as it is, so a link that is still valid cannot replace an attachment.
- **Leftovers.** Anything that stays under `uploads/`, such as an upload no event claims or a copy whose delete failed, expires after 7 days.
- **Batches.** An item of an `events` array may carry `attachment.uploadKey`. The copies run one after another inside the request, which API Gateway ends after 30 seconds, so keep large files to a few per batch.
- **Stored events.** `attachment` is read from the canonical envelope only and is left out of the ledger, Kafka and the archive.

Attachments should have GPS and device metadata removed before upload. The MCP server hands out links to the stored image, and the API stores it unchanged.

## Upload links

`POST /v1/uploads` returns a link that takes one attachment straight to S3. API Gateway hands a whole request to Lambda, which accepts 6 MB per call, so a file over 4 MB cannot travel inside a produce request.

```bash
curl -sS https://api.travel.michaelwheeler.ai/v1/uploads \
  -H "Authorization: Bearer $WOS_TOKEN" -H "Content-Type: application/json" \
  -d '{"eventId":"7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f","contentType":"video/mp4","bytes":48211234}'
```

```json
{
  "uploadKey": "uploads/7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f/attachment.mp4",
  "url": "https://<assets bucket>.s3.us-east-1.amazonaws.com/uploads/7c1d2e3f-…/attachment.mp4?X-Amz-Algorithm=…",
  "method": "PUT",
  "headers": { "content-type": "video/mp4" },
  "expiresAt": "2026-12-22T09:15:00.000Z"
}
```

- `PUT` the file to `url` with every header in `headers`. S3 answers `200`.
- The link is signed for exactly `bytes` and the content type. S3 answers `403` to a body of another size or type, and to a request that starts after `expiresAt`, one hour on.
- A link can stop working before `expiresAt`, when the function's own credentials expire. After any refusal from S3, ask for a new link. The route keeps no state, and a second upload overwrites the first.
- The key holds `eventId` in lower case. Send `uploadKey` back as it is; the event may spell its own id in either case.

| Status | When |
|---|---|
| `400` | The body is not JSON, `eventId` is not a UUID, or `bytes` is not a positive integer |
| `413` | `bytes` is over the cap for its type |
| `415` | The content type is outside the list |

| Content type | Key extension | Cap |
|---|---|---|
| `image/jpeg`, `image/png`, `image/heic` | `jpg`, `png`, `heic` | 50 MB |
| `video/mp4`, `video/quicktime`, `video/x-m4v` | `mp4`, `mov`, `m4v` | 250 MB |
| `audio/mp4`, `audio/m4a`, `audio/x-m4a` | `m4a` | 250 MB |
| `application/octet-stream` | `bin` | 250 MB |

[attachments.ts](src/attachments.ts) holds the list. A megabyte is 1024 × 1024 bytes in every cap. Images have the lower cap because the publishers and the responder read a whole photo into memory.

## The bot inbox

`GET /v1/consume?cursor=<ulid>&limit=50` returns `{items, nextCursor}`, oldest first. Items are `bot_reply` envelopes written by the [responder](../responder/README.md), and expire after 30 days.

Pass `nextCursor` back to get newer items. With nothing new, `items` is empty and `nextCursor` repeats your cursor. `limit` is 1 to 50.

A reply is left out once the reply itself, its question or its trip has been deleted. `nextCursor` moves past it, so a page can hold fewer items than `limit`, or none, while newer replies follow.

## Privacy zones

`GET /v1/privacy-zones` returns `{zones, version}`. `PUT` replaces the whole list, so a client with an old copy could erase newer zones. Guard against that with the version:

1. `GET` the list and keep `version`.
2. `PUT {"zones": [...]}` with the header `If-Match: <version>`. Quotes around the number are accepted.
3. On `409`, the list has changed. Fetch it, merge, and try again.

A `PUT` without `If-Match` always writes. Use a UUID for each zone `id`, because older app builds require one. The zone format is in [shared](../shared/README.md#privacy-zones). The schema checks types and ranges, and a refused list gets a `400` whose `error` names the field. The app's editor applies stricter geometry rules before it saves; the [manage-privacy-zones skill](../../.claude/skills/manage-privacy-zones/SKILL.md) lists them.

```bash
curl -sS -X PUT https://api.travel.michaelwheeler.ai/v1/privacy-zones \
  -H "Authorization: Bearer $WOS_TOKEN" -H "If-Match: 0" -H "Content-Type: application/json" \
  -d '{"zones":[{"id":"0b8f6d52-3c1e-4a7b-9d20-5e6f7a8b9c0d","name":"Example home","kind":"home","center":{"lat":40.0,"lon":-74.0},"radiusM":400}]}'
```

The publishers and the MCP server read this list every time they render or answer, so a new zone also covers older events. Pages that are already published change when the trip is next published.

## Live mode

`/v1/live` controls the [Flink job](../../flink/README.md), which costs about $5.30 a day while running.

| Request | Response |
|---|---|
| `GET` | `{status, running, billing}`, where `billing` is `idle` or `live` |
| `POST {"desired":"on"}` | `202` with `STARTING` and `restoredFromSnapshot` |
| `POST {"desired":"off"}` | `202` with `STOPPING` |
| Already in the requested state | `200` |
| Changing state, or the job has no usable Confluent credentials | `409` with the reason |

- Starting and stopping take minutes. Poll `GET` until `status` is `RUNNING` or `READY`.
- A stop saves a snapshot for the next start. If AWS refuses because the job is crash-looping, the handler forces the stop without one and adds `forced: true`.
- The job runs until someone turns it off.

## Trips

The routes under `/v1/trips/{tripId}` return `404` when the ledger has no `TRIP#<id>` row.

### Listing trips

**`GET /v1/trips`** returns every trip the ledger has started, newest start first. A trip removed with [`trip_delete`](#deleting-a-trip) is left out, and so is a trip whose `trip_start` has not arrived, whose row has no `startedAt`. The owner's section of the homepage reads the list.

```bash
curl -sS https://api.travel.michaelwheeler.ai/v1/trips -H "Authorization: Bearer $WOS_TOKEN"
```

```json
{ "trips": [ { "tripId": "sf-ai-week-2026", "name": "SF AI week", "startedAt": "2026-06-03T16:00:00.000Z",
               "endedAt": null, "status": "live", "withheld": "held", "holdReleasedAt": null } ] }
```

| Field | Value |
|---|---|
| `status` | `live` or `archived` |
| `withheld` | Why friends cannot see the trip, from the shared `withheldReason`: `hidden` (unpublished), `held` (started with Publish while live off, and neither ended nor released) or `null`. A trip that is both reads `hidden` |
| `holdReleasedAt` | When `POST /v1/trips/{tripId}/publish` released a held trip, else `null` |

The response carries no other field of the ledger row.

**`GET /v1/trips/{tripId}`** returns the same object for one trip. It reads the row with a consistent read, so a release made a moment earlier shows. A trip without `startedAt` answers `404`, and a deleted trip `410 this trip was deleted`. The app asks it about the active trip and about the trips that the events in its Outbox and the replies in its Inbox name, to learn that the owner released, renamed or deleted one on the website ([app/README.md](../../app/README.md#a-trip-released-renamed-or-deleted-on-the-website)). The website asks it about the trip on the page: the owner's gear when its panel opens and before Re-publish publishes, and a hidden trip's page when it opens.

**Cost.** The list reads the ledger with a paginated `Scan` ([`readTripStates`](../shared/README.md#reading-every-trip)). DynamoDB reads and bills the whole table before the filter keeps the `STATE` rows, and the table gains a row per event, so each request costs more as events arrive.

The owner's homepage asks for the list when it opens, 30 seconds after an accepted Re-publish, and every 30 seconds while a trip on the atlas is live. A homepage left open through a day with a live trip sends 2,880 requests. On demand, a read unit covers 8 KB of an eventually consistent scan and costs $0.125 per million:

| Ledger size | Read units per request | Per request | Per day, one homepage open while a trip is live |
|---|---|---|---|
| 1.3 MB, about 2,700 rows | 160 | $0.00002 | $0.06 |
| 100 MB | 12,800 | $0.0016 | $4.61 |

Each megabyte is also one more page, read one after another within the function's 29 seconds. When a request becomes slow or the daily cost noticeable, replace the scan with a sparse global secondary index keyed on `sk` and `startedAt`: only `STATE` rows carry `startedAt`, so a `Query` for `sk = STATE` returns the trips alone, newest first.

### Publishing and takedown

**`POST /v1/trips/{tripId}/publish`** marks the trip visible and invokes the [publisher](../publisher/README.md) asynchronously, so `202` means started. For a trip held until it ends, it also sets `holdReleasedAt`, and the trip then publishes live like any other. A second request within 30 seconds returns `debounced: true`, unless the trip is hidden or held. A trip removed with [`trip_delete`](#deleting-a-trip) answers `410 this trip was deleted` and nothing is invoked.

**`DELETE /v1/trips/{tripId}`** takes the trip off the web:

1. sets `visibility: hidden` on the trip's ledger row, which stops both publishers and the MCP server from showing it
2. deletes `trips/<id>/*` from the blog bucket
3. invalidates `/trips/<id>/*` in CloudFront
4. removes the trip from `trips/index.json` and `atlas/data.json`, with the ETag it read as `If-Match`, so a publish that writes the file at the same moment is kept. After three lost writes the request answers `500`
5. sets `takedownCompletedAt`

Repeat the request after a failure; it runs the whole sweep again. The archive and the graph keep the trip, capture continues if it is live, and publishing it brings the page back. On a deleted trip the request still runs the sweep, and the trip stays deleted.

## Health

`GET /v1/health` returns the deployed commit and the last scheduled check:

```json
{"ok":true,"service":"wos-api","sha":"9436c6e","time":"2026-07-05T18:00:00.000Z",
 "dependencies":{"checkedAt":"2026-07-05T17:48:00.000Z","kafka":true,"graph":true,"triggers":true}}
```

`dependencies` is `null` when the last check is more than two hours old. A failed check raises `DependencyAlarm` ([OBSERVABILITY.md](../../docs/OBSERVABILITY.md#alarms)), and its log names the cause.

## Configuration

| Variable | Function | Meaning |
|---|---|---|
| `WOS_TOKENS_PARAM` | All except health | SSM parameter with token hashes. Defaults to `/wos/tokens` |
| `WOS_ASSETS_BUCKET` | produce, uploads | Attachments bucket |
| `WOS_LEDGER_TABLE` | produce, consume, trips, health, dependencies | Ledger table |
| `WOS_KAFKA_BROKERS` | produce, dependencies | Comma-separated bootstrap servers |
| `WOS_KAFKA_SECRET_ARN` | produce, dependencies | Secret with the Confluent API key |
| `WOS_GRAPH_MODE`, `WOS_GRAPH_SECRET_ARN` | dependencies | Graph connection. In `neptune` mode the graph is not checked |
| `WOS_INBOX_TABLE` | consume | Inbox table |
| `WOS_ZONES_TABLE` | zones | Zones table |
| `WOS_MSF_APP` | live | Flink application name. Defaults to `wos-stream-intelligence` |
| `WOS_WEB_BUCKET` | trips | Blog bucket |
| `WOS_DISTRIBUTION_ID` | trips | CloudFront distribution |
| `WOS_PUBLISHER_FN` | trips | Publisher function name |
| `WOS_ARCHIVE_BUCKET` | trips | Archive bucket, read under `events/` |
| `WOS_BUILD_SHA` | health | Git commit of the deployed build |

Locally, `WOS_TOKENS` (a JSON list) replaces the SSM parameter, and `WOS_KAFKA_API_KEY` and `WOS_KAFKA_API_SECRET` replace the secret.

## Tests

```bash
npm test --workspace services/api
```

Most tests use in-memory fakes and the v0.1.0 fixtures from [shared/fixtures](../shared/fixtures/). [test/ledger.int.test.ts](test/ledger.int.test.ts) runs the produce ledger and the trips routes against DynamoDB Local and skips without Docker. [test/produce-deployed.test.ts](test/produce-deployed.test.ts) runs the deployed `produce` handler with its own dependencies, with a stand-in Kafka producer, and checks the `wos-request-id` header on the record it sends.
