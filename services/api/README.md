# Ingest API (`services/api`)

This is the HTTP front door of Wandering OS. It is six small AWS Lambda functions (serverless functions that run per request) behind one Amazon API Gateway HTTP API named `wos-api`. The iOS capture app talks only to this API: it posts captured events here, polls here for bot replies, syncs its privacy-zone list here, turns the live stream job on and off here, and publishes or takes down trip pages from here. Every accepted event is recorded once in a DynamoDB ledger and published once to the Kafka topic `wos.events.v1`; everything downstream — the S3 archive, the graph, the bot, the published trip pages — is fed from that topic, never from this API directly.

## How it fits

![The wos-api stack: five Lambda functions behind API Gateway, writing to S3, DynamoDB, and Kafka](../../docs/diagrams/stack-api.svg)

Diagram index, sources, and editable Lucid versions: [docs/diagrams](../../docs/diagrams/README.md)

The interface, at a glance:

- **Consumes** HTTPS requests. The base URL is the `ApiUrl` output of the `WosApiStack` CloudFormation stack; because the deployment sets `domainReady=true`, the same API is also served at `https://api.travel.michaelwheeler.ai` ([infra/lib/api-stack.ts](../../infra/lib/api-stack.ts)).
- **Produces** event envelopes on `wos.events.v1`, a topic (named, ordered message stream) in Confluent Cloud Kafka. Topic names and the producer live in [services/shared/src/kafka.ts](../shared/src/kafka.ts).
- **Writes** attachment bytes to the assets S3 bucket and rows to the ledger and zones DynamoDB tables; **reads** the inbox DynamoDB table and the SSM parameter `/wos/tokens` (token hashes). Table and bucket definitions are in [infra/lib/core-stack.ts](../../infra/lib/core-stack.ts).

Commands:

- Test: `cd services/api && npm test` (vitest against in-memory fakes — no AWS account or Docker needed). Type check: `npm run typecheck`.
- There is nothing to run locally: the handlers deploy as Lambdas through `WosApiStack`. Merging to main runs CI only; shipping is a manual run of the `backend-deploy` GitHub Actions workflow (since July 2026 merges no longer deploy on their own).

## Routes

| Method | Path | Auth | What it does |
| --- | --- | --- | --- |
| POST | `/v1/produce` | owner token (header) | Accepts one event (multipart, optional attachment) or a batch; stores the blob, records a ledger row, publishes to `wos.events.v1`. Returns `202`. |
| GET | `/v1/consume` | owner token (header or `?token=`) | Pages through the bot-reply inbox, oldest first, by cursor. |
| GET | `/v1/privacy-zones` | owner token (header) | Returns the current privacy-zone list and its version number. |
| PUT | `/v1/privacy-zones` | owner token (header) | Replaces the whole zone list; an `If-Match` version guard rejects stale writes with `409`. |
| GET | `/v1/live` | owner token (header) | Reports the MSF Flink job's status: `{status, running, billing}`. |
| POST | `/v1/live` | owner token (header) | Starts or stops the Flink job — body `{"desired":"on"｜"off"}`. Async: returns `202` with the transitional status; poll GET until it settles. |
| POST | `/v1/trips/{tripId}/publish` | owner token (header) | Fires the final-pass publisher asynchronously (and clears a hidden flag — publish doubles as un-hide). 30 s per-trip cooldown; returns `202 {tripId, status:"publishing"}`. Handler: [src/trips.ts](src/trips.ts). |
| DELETE | `/v1/trips/{tripId}` | owner token (header) | Takedown: marks the trip hidden in the ledger, empties `trips/<id>/*` from the blog bucket, and invalidates `/trips/<id>/*` at CloudFront. Hide-not-delete — nothing leaves the archive, and re-publish undoes it. No `trip_end` is emitted; capture continues if the trip is live. |
| GET | `/v1/health` | none | Build-info ping: `{ok, service, sha, time}`. |

### Authentication

Tokens are random 32-byte secrets. The server never stores them — only SHA-256 hashes, kept as JSON entries in the SSM Parameter Store parameter `/wos/tokens` (a plain String parameter; hashes are not secrets, and a free parameter beats a paid Secrets Manager entry). Each entry carries a `role` (`owner` or `friend`), an optional label, and an optional expiry. Verification is a constant-time hash compare that skips expired entries ([services/shared/src/tokens.ts](../shared/src/tokens.ts)); the Lambda caches the parameter for five minutes per container ([src/auth.ts](src/auth.ts)). Every route except `/v1/health` (produce, consume, zones, live, trips) requires the `owner` role and answers `403` otherwise. Mint a token with `just mint-token`.

Clients send `Authorization: Bearer <token>`. Only `/v1/consume` also accepts `?token=` in the query string, as a fallback for clients that cannot set headers on a polling request.

## POST /v1/produce — the produce flow

The body must be `multipart/form-data` (the standard HTTP encoding for mixed text-and-file uploads) with either an `event` part (one JSON event, plus at most one binary part) or an `events` part (a JSON array; attachments not allowed in batches). The handler is [src/produce.ts](src/produce.ts); each accepted event goes through six steps:

1. **Auth** — verify the bearer token; require the `owner` role.
2. **Multipart parse** — [src/multipart.ts](src/multipart.ts) collects the string fields and at most one file part (any part name: the shipped app names it `blob`, canonical clients `attachment`). The file is size-limited during streaming; anything over 4 MB returns `413`. The cap keeps the whole request under the roughly 6 MB API Gateway-to-Lambda synchronous payload limit after base64 inflation (PRD §3.1), and the `413` message is worded to render verbatim in the app's "Last error" row.
3. **Normalize** — [`normalizeEnvelope`](../shared/src/envelope.ts) turns either wire shape into the canonical envelope defined by the zod schemas (zod is a TypeScript schema-validation library) in [services/shared/src/schema.ts](../shared/src/schema.ts). A payload without a `schema` field is treated as the legacy v0.1.0 shape the shipped app sends: legacy type names are mapped (`locationStream` becomes `location_stream`, and so on), the client id is lowercased into `eventId` (or, if missing or not a UUID, derived deterministically from a SHA-256 of the raw JSON, so re-posting the same payload converges on the same id), `tripId` is filled from the ledger's active-trip pointer, and `metadata` becomes `meta`. The handler then stamps `seq` (a ULID — a 26-character sortable id whose prefix encodes the receipt time) and `receivedAt`. Device `createdAt` stays authoritative for ordering everywhere downstream.
4. **Blob to S3** — the file part, if any, is written to the assets bucket at `assets/<eventId>/attachment.<ext>` (extension from the filename, falling back to a MIME-type table). The key, MIME type, and byte count are stamped into `envelope.meta` as `s3Key`, `mime`, and `bytes`.
5. **Ledger row** — a conditional put of `EV#<eventId>` / `META` into the ledger DynamoDB table ([src/ledger.ts](src/ledger.ts)) makes the event idempotent: a repeat POST of the same event is detected here rather than duplicated downstream. If a prior attempt crashed between this put and the Kafka send, the retry finds the row still in status `received` and repairs it — re-producing with the *original* `seq` and `receivedAt` so replays stay byte-identical. `trip_start` / `trip_end` / `trip_summary` events also update the trip state row; `trip_start` and `trip_end` additionally set and clear the active-trip pointer. Each put also writes `gsi1pk`/`gsi1sk` (`TRIP#<tripId>` and the receipt ULID) into the table's global secondary index `gsi1` — note that nothing queries that index yet; it is reserved capacity for listing a trip's events in receipt order.
6. **Kafka** — the envelope is produced to `wos.events.v1` with an idempotent producer that waits for acknowledgment from all in-sync broker replicas. The message key is the trip id when present, else the device identifier, else the event id, so each trip lands on one partition and is consumed in order. Only then is the ledger row marked `produced`.

The net guarantee is at-least-once delivery with duplicate detection by `eventId`: a duplicate single POST returns `202` with `duplicate: true` and the *original* `seq`, and sends nothing new to Kafka.

Example — a legacy v0.1.0 photo event with an attachment, exactly as the app sends it:

```bash
curl -sS https://api.travel.michaelwheeler.ai/v1/produce \
  -H "Authorization: Bearer $WOS_TOKEN" \
  -F 'event={"id":"7C1D2E3F-4A5B-4C6D-8E9F-0A1B2C3D4E5F","type":"photo","createdAt":"2026-06-03T20:26:33.187Z","text":"golden hour at the pier","metadata":{"width":4032,"height":3024},"blob":{"field":"blob","filename":"pier.jpg","mimeType":"image/jpeg","byteCount":2148377}}' \
  -F 'blob=@pier.jpg;type=image/jpeg'
```

Response (`202 Accepted`):

```json
{ "eventId": "7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f", "duplicate": false, "seq": "01JZFG3H4J5K6M7N8P9Q0R1S2T" }
```

`seq` is the receipt ULID stamped in step 3, echoed so a caller can key follow-up writes on a stable receipt id: every `202` for one event id carries the same `seq` — the original one on duplicates. The responder service keys its phone-inbox rows on it; the iOS app ignores it. The field was added in July 2026, so the deployed API starts returning it when the next backend deploy is dispatched.

A batch (`events` part, JSON array) answers `202 {"accepted": 12, "duplicates": 3}` instead — no per-event `seq`.

## GET /v1/consume — the inbox flow

The phone polls this route for bot replies. The responder service writes each reply into the inbox DynamoDB table under partition key `INBOX` with a ULID sort key (the reply's receipt `seq`, so a redelivered job overwrites its row instead of duplicating it), and a 30-day expiry. This handler ([src/consume.ts](src/consume.ts)) queries that partition in ascending order, so pagination is a plain cursor: pass the `nextCursor` from the previous response to get everything newer. `limit` is clamped to 1–50 (default 50). When there is nothing new, `items` is empty and `nextCursor` echoes your cursor, so a poller can keep re-sending the same value.

The reply-writing side (the responder Lambda) is integration-tested but has not yet been exercised in production, so as of July 2026 this route has only ever returned empty pages in the live account.

Example:

```bash
curl -sS "https://api.travel.michaelwheeler.ai/v1/consume?limit=50" \
  -H "Authorization: Bearer $WOS_TOKEN"
```

Response (`200 OK`):

```json
{
  "items": [
    {
      "schema": 1,
      "eventId": "b3a91c5e-8d24-4f6a-9e07-2c1d5b8a4f30",
      "type": "bot_reply",
      "createdAt": "2026-06-03T20:26:51.412Z",
      "tzOffsetMin": -420,
      "tripId": "sf-jun-2026",
      "streamSessionId": null,
      "text": "That pier light is worth the detour — where are you headed next?",
      "meta": { "replyTo": "7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f" }
    }
  ],
  "nextCursor": "01JXYZ7Q0M3N4P5Q6R7S8T9V0W"
}
```

## GET and PUT /v1/privacy-zones

Privacy zones are the areas (home, lodging) whose coordinates must never reach friend-facing surfaces. The server copy in the zones DynamoDB table is what the publisher, the MCP server (the query endpoint AI assistants use, via the Model Context Protocol), and the live feed scrub against, so a zone applies retroactively to fixes captured before it existed. The app syncs this list on launch. Zone shape — circle center plus radius, optional polygon refinement, optional mask-to point — is defined in [services/shared/src/zones.ts](../shared/src/zones.ts).

PUT replaces the whole list, which invites a lost-update problem: a stale client could silently wipe zones added elsewhere. So every response carries an integer `version`, and clients echo it back in an `If-Match` header ([src/zones.ts](src/zones.ts)). A version mismatch — or a conditional-write failure when two writers race — returns `409`; the client should GET the latest, merge, and retry. Clients that never send `If-Match` still write (nothing breaks), but get no stale-write protection.

Example — read, then replace:

```bash
curl -sS https://api.travel.michaelwheeler.ai/v1/privacy-zones \
  -H "Authorization: Bearer $WOS_TOKEN"
```

```json
{ "zones": [], "version": 0 }
```

```bash
curl -sS -X PUT https://api.travel.michaelwheeler.ai/v1/privacy-zones \
  -H "Authorization: Bearer $WOS_TOKEN" \
  -H "If-Match: 0" \
  -H "Content-Type: application/json" \
  -d '{"zones":[{"id":"home","name":"Home","kind":"home","center":{"lat":42.3601,"lon":-71.0589},"radiusM":400}]}'
```

```json
{
  "zones": [
    { "id": "home", "name": "Home", "kind": "home", "center": { "lat": 42.3601, "lon": -71.0589 }, "radiusM": 400 }
  ],
  "version": 1
}
```

## GET and POST /v1/live — live-mode control

The remote on/off switch for the paid Flink stream job (the AWS Managed Service for Flink application `wos-stream-intelligence`, PRD §11.2). It exists so the owner can start or stop live mode from the phone, instead of running `just live-up` / `just live-down` at a laptop with the AWS CLI. This is the one route that is **control plane, not data plane** — it never touches Kafka, S3, or the graph. It only flips the KDA application between `READY` (stopped, $0/day) and `RUNNING` (~$5.30/day), and reports where it is. The handler is [src/live.ts](src/live.ts).

`GET /v1/live` returns `{ status, running, billing }`, where `status` is the raw MSF `ApplicationStatus` (`READY`, `STARTING`, `RUNNING`, `STOPPING`, …), `running` is `status === "RUNNING"`, and `billing` is `"idle"` while stopped or `"live"` otherwise.

`POST /v1/live` with `{"desired":"on"}` or `{"desired":"off"}` changes it:

- **Async by necessity.** MSF takes minutes to start (it spins up a small cluster) or stop (it takes a savepoint on the way down), well past the API Gateway sync limit. So a change is fire-and-report: the handler issues the start/stop and returns `202` with the transitional status (`STARTING` / `STOPPING`). The client polls `GET /v1/live` until it settles. The iOS app does this automatically after a toggle.
- **`on` from stopped** lists snapshots and starts with `RESTORE_FROM_LATEST_SNAPSHOT` when one exists (no topic reprocessing) or `SKIP_RESTORE_FROM_SNAPSHOT` otherwise — the same choice `tools/bin/live-up.sh` makes. **`off` from running** issues a graceful stop (`Force: false`), so MSF snapshots state first, matching `--no-force` in `live-down.sh`.
- **Idempotent.** `on` while already `RUNNING`/`STARTING` (or `off` while already `READY`/`STOPPING`) returns `200` and issues no second start/stop — a double-tap can't double-provision.
- **`409` on a transitional state.** Asking to start while `STOPPING` (or vice versa) is refused with a "wait for it to settle, then retry" message rather than fighting an in-flight transition.
- **WYSIWYG — no auto-off.** Turning it on and leaving it leaves it on. There is deliberately no idle timer and no trip-end hook; stopping is always an explicit `off`.

```bash
# check
curl -sS https://api.travel.michaelwheeler.ai/v1/live \
  -H "Authorization: Bearer $WOS_TOKEN"
# {"status":"READY","running":false,"billing":"idle"}

# turn on
curl -sS -X POST https://api.travel.michaelwheeler.ai/v1/live \
  -H "Authorization: Bearer $WOS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"desired":"on"}'
# 202 {"status":"STARTING","running":false,"billing":"live","restoredFromSnapshot":true}
```

## GET /v1/health

Unauthenticated liveness and build check ([src/health.ts](src/health.ts)). `sha` is the git commit the running code was built from (set from `GITHUB_SHA` at deploy; `dev` locally).

```bash
curl -sS https://api.travel.michaelwheeler.ai/v1/health
```

```json
{ "ok": true, "service": "wos-api", "sha": "9436c6efb1479b31d9240da0d97012800ca55dfa", "time": "2026-07-06T14:02:11.408Z" }
```

## Configuration

Each Lambda gets only the environment variables it needs (wired in [infra/lib/api-stack.ts](../../infra/lib/api-stack.ts)):

| Variable | Used by | Meaning |
| --- | --- | --- |
| `WOS_ASSETS_BUCKET` | produce | S3 bucket for attachments. |
| `WOS_LEDGER_TABLE` | produce, trips | DynamoDB ledger table. |
| `WOS_INBOX_TABLE` | consume | DynamoDB inbox table. |
| `WOS_ZONES_TABLE` | zones | DynamoDB zones table. |
| `WOS_TOKENS_PARAM` | produce, consume, zones, live, trips | SSM parameter holding token hashes (default `/wos/tokens`). `WOS_TOKENS` overrides with inline JSON for local tests. |
| `WOS_MSF_APP` | live | Name of the MSF Flink application to start/stop (default `wos-stream-intelligence`). The `live` λ's IAM is scoped to exactly this application's ARN. |
| `WOS_WEB_BUCKET` | trips | Blog bucket whose `trips/<id>/*` objects a takedown sweeps. |
| `WOS_DISTRIBUTION_ID` | trips | CloudFront distribution a takedown invalidates (`/trips/<id>/*`). |
| `WOS_PUBLISHER_FN` | trips | Name of the final-pass publisher Lambda that `POST …/publish` async-invokes. |
| `WOS_KAFKA_BROKERS` | produce | Comma-separated Confluent Cloud bootstrap servers. |
| `WOS_KAFKA_SECRET_ARN` | produce | Secrets Manager ARN of the Kafka API key. Deliberately an ARN, not a value: the Lambda resolves it at cold start via [services/shared/src/secrets.ts](../shared/src/secrets.ts), because deploy-time secret references go stale across rotations. Setting `WOS_KAFKA_API_KEY`/`WOS_KAFKA_API_SECRET` directly wins over the ARN, which is how tests and local runs skip AWS. |
| `WOS_BUILD_SHA` | health | Build commit, set from `GITHUB_SHA` at synth. |

## Where to look next

- The event contract (envelope schemas, legacy fixtures, Kafka topics, token helpers): [services/shared](../shared/)
- The consumers of `wos.events.v1`: [services/archiver](../archiver/) (S3 archive), [services/graph-writer](../graph-writer/) (graph projection), and [services/live-publisher](../live-publisher/) (live trip feed)
- The bot that writes the inbox this API serves: [services/responder](../responder/)
- Infrastructure for this stack: [infra/lib/api-stack.ts](../../infra/lib/api-stack.ts); tables and buckets in [infra/lib/core-stack.ts](../../infra/lib/core-stack.ts)
- The product spec: [docs/PRD.md](../../docs/PRD.md) (§3 wire contract, §5 ingest)
