# Shared

`@wos/shared` holds the event contract and the plumbing every service needs: zod schemas, the Kafka and graph clients, bearer tokens, privacy zones, secrets, ids and logging. The API, the consumers, the publishers, the MCP server and the `tools/` scripts all import it. Define event shapes here and nowhere else.

## Entry point

[src/index.ts](src/index.ts) re-exports every module. There is no build step: the package exports TypeScript source, and each Lambda bundle compiles it.

| Module | What it provides |
|---|---|
| [schema.ts](src/schema.ts) | `envelopeSchema`, `uploadedAttachmentSchema`, `uploadRequestSchema`, `CANONICAL_TYPES`, `LEGACY_TYPE_MAP` |
| [envelope.ts](src/envelope.ts) | `normalizeEnvelope`, `geoOf`, `isBotTrigger`, `isBotEvent`, `localDayOf`; `holdsPage`, `isHeld`, `withheldReason` and `TRIP_VISIBILITY_FIELDS` for trips held until they end, hidden or deleted |
| [kafka.ts](src/kafka.ts) | `TOPICS`, the producer, `messageKeyFor`, `forwardRecords`, `decodeKafkaEvent`, `parseEnvelopeRecord` |
| [graph.ts](src/graph.ts) | `createGraphClient` for AuraDB, Neo4j and Neptune; `runTransactionWork` and `oneAtATime`, which keep [the statements of a transaction](#statements-of-a-transaction) in order, also for a stand-in graph in a test |
| [tokens.ts](src/tokens.ts) | `mintToken`, `hashToken`, `verifyToken`, `bearerFrom` |
| [zones.ts](src/zones.ts) | `zoneSchema`, `pointInZone`, `zoneVerdict` |
| [revisions.ts](src/revisions.ts) | Edits and deletes: `revisionOf`, `reviseEnvelope`, `applyRevisions`, `createDdbRevisionStore`, which types allow which change (`canEditText`, `canMove`, `canClearPlace`, `canDelete`), and the rule that deletes a bot reply with its question (`revisionFor`, `questionOf`, `withQuestionDelete`) |
| [tripTombstones.ts](src/tripTombstones.ts) | Deleted trips: `createDdbTripTombstoneStore`, `createMemoryTripTombstoneStore`, `deletedTripIds` |
| [deletions.ts](src/deletions.ts) | `createDdbDeletionCheck`, which tells whether an event was deleted, by itself or with its trip |
| [tripStates.ts](src/tripStates.ts) | Every trip's `STATE` row and every deleted event in the ledger, from one scan: `readTripsAndDeletes` and `readTripStates` ([Reading every trip](#reading-every-trip)) |
| [stays.ts](src/stays.ts) | The window of a stay and the rule that removes one: `stayWindowOf`, `deletedFixTimes`, `deletedFixTime`, `holdsDeletedFix` |
| [strays.ts](src/strays.ts) | What the public sees of single events, for the publisher and the MCP server: `PUBLISHED_EVENT_TYPES`, `isPublishedType`, and `strayExcerpt` for the text of an event outside every trip. The website has a copy of the excerpt's length in [strayChanges.ts](../../web/src/lib/strayChanges.ts), whose test compares it with this package |
| [secrets.ts](src/secrets.ts) | `resolveSecretEnv` |
| [ids.ts](src/ids.ts), [geo.ts](src/geo.ts), [logger.ts](src/logger.ts) | `uuidFromSha256`, `botReplyIdFor` (the id of the bot's reply to a question) and `newSeq`; `haversineMeters`; [`createLogger`](#logging), a JSON-lines logger, and `childLogger` |

## The canonical envelope

Every event on the bus and in the archive has this shape, checked by `envelopeSchema`:

```json
{
  "schema": 1,
  "eventId": "e3b7a0f2-8c4d-4e5a-9b1c-2d3e4f5a6b7c",
  "type": "note",
  "createdAt": "2026-06-03T18:24:07.412Z",
  "tzOffsetMin": -420,
  "tripId": "sf-ai-week-2026",
  "streamSessionId": null,
  "text": "Agent demos on every screen",
  "meta": { "lat": 37.784, "lon": -122.401 },
  "seq": "01JZ8M2T4YV9QW3R5T7X9A1B2C",
  "receivedAt": "2026-06-03T18:24:09.120Z"
}
```

| Field | Set by | Rules |
|---|---|---|
| `schema` | Client | Always `1` |
| `eventId` | Client | UUID, and the idempotency key everywhere. A client may send it in either case; the API stores it in [lower case](#event-ids) |
| `type` | Client | One of the 20 event types |
| `createdAt` | Client | ISO 8601 with offset. The device clock decides event order |
| `tzOffsetMin` | Client | Minutes from UTC, −840 to 840, or null |
| `tripId` | Client | Null for events outside a trip |
| `streamSessionId` | Client | Groups the points of one location stream, or null |
| `text` | Client | Null when there is none |
| `meta` | Client | Any JSON object: coordinates, device details, dimensions |
| `seq` | API | ULID assigned on receipt. Breaks ties in `createdAt` and orders replays |
| `receivedAt` | API | Server receipt time |

`geoOf` reads coordinates from `meta` as `lat`, `lon`, `alt` and `hAcc`, or as `latitude`, `longitude`, `altitude` and `horizontalAccuracy`.

### Event ids

An event id names the event's ledger row, archive object, graph node, attachment and published files, and an edit or delete looks for them in lower case.

- `normalizeEnvelope`, which only the API calls, lowers `eventId`, and `meta.targetEventId` and `meta.replyTo` of a canonical payload. `uploadRequestSchema` lowers the id that goes into an upload key.
- `envelopeSchema`, which the consumers parse with, keeps an id as it is. A replayed event therefore keeps the id that its archive object and graph node already have.

### Uploaded attachments

A client that sent a file to S3 ahead of its event names the file in one more top-level member of the event it posts:

```json
{ "schema": 1, "eventId": "7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f", "type": "video", "…": "…",
  "attachment": { "uploadKey": "uploads/7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f/attachment.mp4" } }
```

- `normalizeEnvelope` checks the member with `uploadedAttachmentSchema` and returns it as `upload`, beside the envelope. A malformed one throws `EnvelopeError`.
- `envelopeSchema` drops it, which keeps it off the bus and out of the archive. The [API](../api/README.md#attachments) turns it into `meta.s3Key`, `meta.mime` and `meta.bytes`, the fields a file sent inside the request gets.
- It is read from canonical payloads. In a v0.1.0 payload an `attachment` member is ignored.
- `uploadRequestSchema` checks the request for an upload link: `{eventId, contentType, bytes}`.

### The 20 event types

| Group | Types |
|---|---|
| Captures | `note`, `location`, `location_stream`, `photo`, `video`, `audio`, `sensor_snapshot`, `bluetooth`, `llm_exchange`, `workout` |
| Trip lifecycle | `trip_start`, `trip_end`, `trip_summary`, `trip_pause`, `trip_resume` |
| Changes to an earlier event | `event_edit`, `event_delete` |
| Removal of a whole trip | `trip_delete` |
| Created by the server | `stay` (a detected stop, from Flink), `bot_reply` (the answer to an `@bot` message) |

The iOS app sends `workout` for the Apple Watch workouts it imports during a trip ([PRD §4.12](../../docs/PRD.md)). The ids of a workout and of its route fixes come from `uuidFromSha256` over the workout's HealthKit UUID, so they are version-8 UUIDs. [ids.test.ts](test/ids.test.ts) pins the vectors that `WorkoutIdentityTests` in the app also checks.

### Edits and deletes

`event_edit` replaces the text, the time or the place of an earlier event. `event_delete` removes one from the graph, the published pages and the MCP server. Both name it in `meta.targetEventId`. The archive keeps the original event and its file.

| Field of an `event_edit` | Meaning |
|---|---|
| `text` | The new text. `null` leaves the text as it is |
| `meta.newCreatedAt` | The new capture time, an ISO-8601 instant. The event keeps its `tzOffsetMin`, `seq` and trip |
| `meta.place` | The new coordinates, `{lat, lon}` in degrees, or `null` to remove the event's own coordinates. Nested, because `geoOf` and Flink read `meta.lat` and `meta.lon` of any envelope |

The schema refuses an edit that changes none of the three.

| Type of the target | Text can be edited | Can be moved (`canMove`) | Can be deleted |
|---|---|---|---|
| `note`, `photo`, `video`, `audio`, `workout` | Yes | Yes | Yes |
| `location` (its place can be replaced and not removed: `canClearPlace` is false) | Yes | Yes | Yes |
| `trip_summary` | Yes | No | Yes |
| `trip_start` (its text is the trip's name, which cannot be empty) | Yes | No | No |
| `trip_end`, `stay`, `event_edit`, `event_delete`, `trip_delete` | No | No | No |
| All others | No | No | Yes |

- Text, time and place each come from the newest edit that carries them: the newest `createdAt`, then the highest `seq`. A delete is final.
- Both may arrive before their target, and repeats are harmless.
- A `bot_reply` counts as deleted once the question it answers, named in its `meta.replyTo`, has a delete, whether the reply arrived before the delete or after it. Edits of the question leave the reply as it is. Every consumer applies this rule through `revisionFor`. One that reads the two revisions one at a time uses `questionOf` with `withQuestionDelete` or `createDdbDeletionCheck`.
- A place set by an edit counts as the event's own coordinates: the event joins the route, and every public surface applies the privacy zones to it. A new place drops the altitude and accuracy of the old one.
- The merged result is one ledger row per target, `REV#<tripId>` / `<eventId>` (`REV#UNTRIPPED` outside a trip), where text, time and place each keep the stamp of the edit that set them and each is written with its own conditional update. The API writes it before the event goes to Kafka. The publishers and the graph-writer read it, so an edit or a delete shows on the pages even where the graph lags behind. The MCP server reads the deletes there with [`readTripsAndDeletes`](#reading-every-trip), and gets every edit through the graph. `GET /v1/consume` and the responder ask it with `createDdbDeletionCheck` what was deleted.
- Readers of the archive call `applyRevisions` on what they load.
- Two clients keep a copy of the table's rules, to offer only the changes the API accepts: the app in [EventRevisions.swift](../../app/BasicEventProducer/Models/EventRevisions.swift), for editing and deleting, and the website's owner mode in [ownerRules.ts](../../web/src/lib/ownerRules.ts), for editing, moving and deleting, whose test compares it with this package. Change all three together.

### Deleted trips

`trip_delete` removes a whole trip from the graph, the published pages, the homepage atlas and the MCP server:

```json
{ "schema": 1, "eventId": "<uuid>", "type": "trip_delete", "createdAt": "2026-07-09T10:00:00Z",
  "tzOffsetMin": null, "tripId": "sf-ai-week-2026", "streamSessionId": null, "text": null, "meta": {} }
```

- It needs `tripId`. `text` is null and `meta` is empty, so it carries no device details and no file.
- The schema takes it for any trip. The app ([app/README.md](../../app/README.md#deleting-a-trip)) and the website's owner mode ([web/README.md](../../web/README.md#delete-a-trip)) offer it only for a trip that has ended.
- It becomes no graph node, cannot be edited or deleted, and is left out of every page.
- The tombstone is `deletedAt` on the trip's ledger row `TRIP#<tripId>/STATE`, written with `visibility: hidden` by `createDdbTripTombstoneStore`. The produce function writes it before the event goes to Kafka, `just replay` before it sends anything, and the graph-writer when it handles the event. The first time is kept. `withheldReason` answers `'deleted'` for the row, whatever else it holds.
- Events of the trip that arrive afterwards are accepted and archived, and every consumer ignores them.
- The S3 archive and the uploaded originals keep the trip. `applyRevisions` drops every event of a trip that has a `trip_delete`, and the `trip_delete` itself, so the archive alone cannot rebuild the trip. `deletedTripIds` names those trips.

### Stays and deleted location points

Flink computes a stay from every event with coordinates between the stay's start and its end, and a stay keeps no list of those events. Deleting one of them removes the whole stay:

| Rule | Detail |
|---|---|
| A stay is removed | When the capture time of a deleted event that was captured with coordinates lies between the stay's start and its exact end, both included. An edit that moves the event, or gives it a place or takes it away, changes neither |
| Exact end | `meta.end` of the `stay` event. A stay without one ends at its start plus `meta.durationMin`, which is rounded to the minute |
| Where the capture time is kept | On the deleted event's `REV#` row, in the fields below |
| Events that count | Any type that can be deleted and was captured with coordinates, such as a located photo. Deleting an event captured without coordinates leaves the stay in place |

The API stores the capture with the delete. It reads it from the event's `EV#` row, which keeps the time and whether the event came with coordinates (`located`) as captured:

| Field of the `REV#` row | The deleted event |
|---|---|
| `fixT`, in epoch ms | Was captured at this time, with coordinates |
| `fixT: null` | Was captured without coordinates |
| `captureT`, in epoch ms | Was captured at this time. Its `EV#` row is from before the API recorded `located`. A reader that finds the event goes by the place it finds: the graph-writer completes `located` before an edit first changes the event's place |
| None of these | Had not arrived when it was deleted, or was captured without coordinates and deleted before the API stored the capture |

In the last two cases the graph-writer adds `fixT` through `recordDeletedFix` when it handles the delete or the event. The first value of a field is kept.

[stays.ts](src/stays.ts) holds the rule. `stayWindowOf` gives a stay's window, and `holdsDeletedFix` tells whether a capture time lies in it. The times come from `deletedFixTimes` for ledger rows, from `deletedFixTimesIn` for archived envelopes, and from `deletedFixTime` for one deleted event that a reader still finds. The graph-writer, the publishers and the MCP server call them.

### Trips held until they end

A `trip_start` with `meta.publishWhileLive: false` holds the trip's public page until the trip ends (PRD §9.3). Without the key, or with `true`, the page publishes while the trip is live.

| Helper | Answers |
|---|---|
| `holdsPage(envelope)` | Whether this `trip_start` holds its trip. From it the API and the graph-writer store `publishWhileLive: false` on the trip's `STATE` row in the ledger |
| `isHeld(state)` | Whether that row holds the trip now: `publishWhileLive` is `false`, and neither `endedAt` nor `holdReleasedAt` is set. `POST /v1/trips/{tripId}/publish` sets `holdReleasedAt` |
| `withheldReason(state)` | `'deleted'` when the row has `deletedAt`, else `'hidden'`, `'held'` or `null`, for the publishers and the MCP server |
| `tripStartStored(state)` | Whether the row has `startedAt`, which the API and the graph-writer write with the hold. Before it, the live-publisher builds no first page, `just publish --atlas` leaves the trip off the homepage map unless it has been published, and the MCP server treats the trip as held. `withheldReason` leaves this case out |
| `TRIP_VISIBILITY_FIELDS` | The `STATE` fields the rule reads. `TripVisibilityState` is derived from the list, and a reader that projects the row, such as the MCP server's scan, projects these |

### Reading every trip

`readTripsAndDeletes(ddb, table)` returns two lists from one scan of the ledger, each in no particular order:

- `trips`: the `TRIP#<tripId>/STATE` row of every trip, with the fields in `TRIP_STATE_FIELDS`: `tripId`, `name`, `status` and `TRIP_VISIBILITY_FIELDS`. A field the visibility rule gains reaches every caller. A row without a string `tripId` is left out
- `deletedEvents`: every event with an `event_delete`, with its trip and [its capture time](#stays-and-deleted-location-points) (`fixT` or `captureT`)

The MCP server keeps the result for 60 seconds. `readTripStates(ddb, table)` returns the trips alone, for the API's `GET /v1/trips`. A failing read throws.

The scan is paginated and filtered on the key. DynamoDB reads, and bills, the whole table before the filter, so the deletes add nothing to its cost, and a call costs more as the ledger gains events. [services/api/README.md](../api/README.md#trips) has the cost and the index that would replace the scan for the trip list.

## The v0.1.0 shape and golden fixtures

`/v1/produce` must accept what version 0.1.0 of the app sent, permanently. That shape is:

```
{ id, type, createdAt, text?, metadata?, blob? }
```

| | v0.1.0 | Canonical |
|---|---|---|
| Discriminator | No `schema` key | `"schema": 1` |
| Binary multipart part | `blob` | `attachment` |
| Type names | `locationStream`, `sensorSnapshot`, `llm`, others unchanged | `location_stream`, `sensor_snapshot`, `llm_exchange` |
| Time zone, trip, stream session | Absent | Present |

The files in [fixtures/](fixtures/) define it exactly: `legacy-note.json`, `legacy-location.json`, `legacy-location-stream.json` and `legacy-photo.json`. Tests here and in `services/api` read them. Treat them as frozen, and add a new fixture when a client starts sending a new shape.

`normalizeEnvelope(input, { rawEventJson, receivedAt, activeTripId })` accepts both shapes and returns a canonical envelope. For a v0.1.0 payload it fills the gaps:

| Field | Source |
|---|---|
| `eventId` | The client UUID, or a UUID hashed from the raw JSON, so a retry gets the same id |
| `createdAt` | `createdAt`, then `metadata.timestamp`, then the receipt time |
| `tripId` | The trip that is active on the server |
| `tzOffsetMin` | Null |

Invalid input throws `EnvelopeError`. The app shows its message to the user, so keep it readable.

## Kafka

| Topic | Content |
|---|---|
| `wos.events.v1` | Every event, as a canonical envelope |
| `wos.derived.v1` | Output of the Flink job: `stay` envelopes and `live_stats.v1` records |
| `wos.bot.jobs.v1` | Envelopes whose text starts with `@bot` |
| `wos.graphed.v1` | Every `wos.events.v1` and `wos.derived.v1` record, forwarded unchanged by the graph-writer once stored. A `trip_delete` comes before its batch is written, and an edit or delete also when that write fails |

- `messageKeyFor` picks the message key: trip id, then device id (`meta.device.idfv`), then event id. Events of one trip therefore share a partition and stay in order.
- The producer is a singleton per Lambda container, idempotent, and waits for all in-sync replicas.
- With an API key set it connects over SASL/PLAIN and TLS. Without one it connects in plaintext, for local brokers.
- `parseEnvelopeRecord` throws on a malformed record, which sends the batch to the dead-letter queue after Lambda's retries.

Record headers:

| Header | Constant | Set by | Meaning |
|---|---|---|---|
| `wos-request-id` | `REQUEST_ID_HEADER` | `/v1/produce`; the graph-writer copies it to `wos.graphed.v1` and `wos.bot.jobs.v1` | API Gateway request id of the call that accepted the event |
| `wos-replay` | `REPLAY_HEADER` | `just replay` | The record was re-produced from the archive. Its presence is the mark. |
| `wos-source-topic` | `SOURCE_TOPIC_HEADER` | the graph-writer, on `wos.graphed.v1` | Topic the record was first consumed from |

Replayed records and the Flink job's output carry no request id.

## Logging

`createLogger(component)` writes one JSON object per line to standard output, which Lambda sends to the function's log group:

```json
{"level":"info","component":"graph-writer","msg":"processed","time":"2026-12-21T23:54:23.945Z","eventId":"30135593-…","outcome":"graphed"}
```

- `childLogger(log, fields)` returns a logger that adds `fields` to every line it writes through `log`, such as the request id of an API request. A field passed to a call wins over a bound one, and a field whose value is `undefined` leaves no key.
- An `Error` value is written as `name: message`.
- A log call never throws. A line whose fields cannot be serialized is written with `logError` in place of them, and a sink that throws is ignored.
- Log ids, types, counts, sizes, Kafka positions and timings. Tokens, request bodies, coordinates, device metadata, IP addresses and user agents stay out of the logs.

Consumers build their fields with two helpers from [kafka.ts](src/kafka.ts), so every service names a record the same way:

| Helper | Fields |
|---|---|
| `batchFields(records)` | `count`, `eventIds`, `spans` (one `topic/partition:first-last` per topic-partition), and `requestIds` and `replay` when a record carries those headers |
| `recordFields(record, envelope?, { startedAt })` | `eventId`, `seq`, `type`, `tripId`, `topic`, `partition`, `offset`, `lagMs` (time since the record was written to Kafka), `tookMs` (time since `startedAt`), `requestId`, `replay` |

Without an envelope, `recordFields` reads the four ids from the record value, so a record that fails validation is still named. Neither helper reads anything else from the value.

[docs/OBSERVABILITY.md](../../docs/OBSERVABILITY.md) lists the lines each service writes.

## Graph client

`createGraphClient(graphConfigFromEnv())` returns a client with `read(query, params)`, `transaction(run => …)` and `close()`.

| `WOS_GRAPH_MODE` | Connection | `transaction` |
|---|---|---|
| `aura` (default) | Bolt through `neo4j-driver` | One atomic transaction |
| `neptune` | HTTPS `POST /openCypher`, signed with SigV4 | Statements commit one at a time |

Keep queries to the subset of openCypher both support, without APOC procedures. Writes use `MERGE`, so a partly applied Neptune write is safe to retry.

### Statements of a transaction

The statements passed to `run` take effect in the order they were issued, whether or not the caller awaits them. On AuraDB the ones issued without waiting share a round trip, so await an answer only when a later statement depends on it:

```ts
await graph.transaction(async (run) => {
  const [last] = await run(`MATCH … RETURN e.eventId AS eventId`, { tripId })
  void run(`MERGE (e:Event {eventId:$eventId})`, { eventId })
  void run(`MATCH … MERGE (p)-[:NEXT]->(e)`, { predId: last?.eventId, eventId })
})
```

| Case | Result |
|---|---|
| A statement is still open when the function returns | The transaction waits for it before it commits |
| A statement fails | The later ones do not run. They and the transaction reject with its error, also when the caller did not look at it |
| AuraDB asks for a retry | The function runs again from the start, so it leaves variables outside it unchanged |
| A statement is issued after the transaction has ended | It rejects, and nothing is sent |

An `async` helper that awaits an answer has to be awaited too: its promise rejects when a statement fails, and Node ends the process on a rejection that nobody handles.

## Tokens

Tokens are 32 random bytes in base64url. Only their SHA-256 hashes are stored, as a JSON list in the SSM parameter `/wos/tokens`:

```json
{ "hash": "<sha256 hex>", "role": "friend", "label": "alice", "createdAt": "…", "expiresAt": "…" }
```

| Role | Access |
|---|---|
| `owner` | Every API route, and MCP including `query_graph`, links to video and audio files, held trips and every event outside the trips |
| `friend` | MCP only |

`verifyToken` compares in constant time and skips expired entries. An `expiresAt` it cannot parse counts as expired. Manage tokens with `just mint-token`, `just list-tokens` and `just revoke-token`.

## Privacy zones

A zone is an area whose coordinates must never be published. This one, in [fixtures/zone-app-drawn.json](fixtures/zone-app-drawn.json), is
what the app's editor writes for a four-point shape with a decoy:

```json
{
  "id": "0b8f6d52-3c1e-4a7b-9d20-5e6f7a8b9c0d",
  "name": "Example home",
  "center": { "lat": 40, "lon": -74 },
  "radiusM": 477,
  "kind": "home",
  "polygon": [[-74.004, 39.997], [-73.996, 39.997], [-73.996, 40.003], [-74.004, 40.003]],
  "maskTo": { "lat": 40.0015, "lon": -74.002, "name": "City library" }
}
```

`zoneVerdict(lat, lon, zones)` decides what an exit point does with a coordinate:

| Verdict | When | Effect |
|---|---|---|
| `clear` | Outside every zone, or exactly on a `maskTo` point | Publish it |
| `drop` | Inside a zone without `maskTo` | Remove the coordinate |
| `mask` | Inside zones that all have `maskTo` | Replace it with the first matching zone's `maskTo` point |

- The boundary counts as inside, and `drop` wins when zones overlap.
- When `polygon` is present the server uses it and ignores the circle. Clients that only know circles use `center` and `radiusM`, so make the circle cover the polygon. The app sets `radiusM` to reach the farthest vertex.
- Polygon vertices are `[lon, lat]`, as in GeoJSON.
- For stays, pass `STAY_ZONE_MARGIN_M` (250 m) as the fourth argument, which widens every zone. The phone sends no fixes from inside a zone without a decoy, so time spent there can appear as a stay at the last fix outside it.

Zones live in DynamoDB and are edited through [`/v1/privacy-zones`](../api/README.md).

## Configuration

`resolveSecretEnv()` returns a copy of the environment with secrets filled in from Secrets Manager, cached for five minutes. A value already set directly wins over its ARN, which is how local runs skip Secrets Manager.

| Secret ARN variable | Secret content | Fills in |
|---|---|---|
| `WOS_KAFKA_SECRET_ARN` | `{username, password}` | `WOS_KAFKA_API_KEY`, `WOS_KAFKA_API_SECRET` |
| `WOS_GRAPH_SECRET_ARN` | `{uri, username, password}` | `WOS_GRAPH_URI`, `WOS_GRAPH_USER`, `WOS_GRAPH_PASSWORD` |
| `WOS_ORIGIN_VERIFY_SECRET_ARN` | String | `WOS_ORIGIN_VERIFY` |
| `WOS_OWNER_TOKEN_SECRET_ARN` | String | `WOS_OWNER_TOKEN` |

Other variables read here:

| Variable | Meaning |
|---|---|
| `WOS_KAFKA_BROKERS` | Comma-separated bootstrap servers; required to produce |
| `WOS_KAFKA_CLIENT_ID` | Defaults to `wos` |
| `WOS_GRAPH_MODE` | `aura` (default) or `neptune` |
| `WOS_GRAPH_DATABASE` | Optional Neo4j database name |
| `WOS_NEPTUNE_ENDPOINT` | Required in `neptune` mode |
| `AWS_REGION` | Defaults to `us-east-1` |

## Tests

```bash
npm test --workspace services/shared
```

`kafka.int.test.ts` starts Redpanda, `graph.test.ts` starts Neo4j 5, and `revision-store.int.test.ts`, `trip-tombstones.int.test.ts` and `trip-states.int.test.ts` start DynamoDB Local; all five skip without Docker. [src/envelope.ts](src/envelope.ts) must keep 100% branch coverage.

To add an event type, follow the [add-an-event-type skill](../../.claude/skills/add-an-event-type/SKILL.md). It lists every consumer that needs a change.
