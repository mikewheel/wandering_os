# services/shared — the event contract and shared plumbing

`@wos/shared` is the npm workspace that every TypeScript service in this
repository imports. It defines the one event schema the whole system agrees
on, converts the shipped iPhone app's original payload format into that
schema, and provides the shared infrastructure clients: Kafka, the graph
database, bearer tokens, privacy-zone geometry, and secret resolution. It is a
library, not a deployed service — it runs inside whichever AWS Lambda function
or command-line tool imports it.

If you change anything in this package, you are changing the contract for
every producer and consumer at once. That is the point: schemas are defined
here once and imported everywhere, never redefined.

## How it fits

Events flow from the iOS capture app through an HTTP API into Kafka (a
durable, ordered message bus; a "topic" is a named stream on it), and from
Kafka into consumers that archive to S3, build a graph database, answer
questions, and publish trip pages. Every hop uses the envelope schema and
client helpers defined here.

The library has no HTTP routes, buckets, or tables of its own. Code in it
reaches three external systems on behalf of the service that imports it:

- **Kafka** (Confluent Cloud in production, Redpanda locally) — topics
  `wos.events.v1`, `wos.derived.v1`, `wos.bot.jobs.v1`, `wos.events.dlt`.
- **A graph database** — Neo4j AuraDB by default, Amazon Neptune as the
  alternative, selected by `WOS_GRAPH_MODE`.
- **AWS Secrets Manager** — resolved at cold start and cached for five
  minutes per Lambda container.

Configuration is entirely through `WOS_*` environment variables; see
[Configuration](#configuration) below.

## Build, test, run

There is no build step: other workspaces import the TypeScript source directly
(`"exports": { ".": "./src/index.ts" }` in [package.json](package.json)).

```sh
npm test -w services/shared          # vitest unit + integration tests
npm run typecheck -w services/shared # tsc --noEmit
```

Tests need Docker for two integration suites and nothing else — no AWS
credentials, no network services. Details in [How to test](#how-to-test).

## The canonical envelope

Every event on every Kafka topic is one JSON object matching `envelopeSchema`
in [src/schema.ts](src/schema.ts). The schema is written in zod, a TypeScript
validation library whose schemas both check data at runtime and generate the
static types — so the `Envelope` type and the validation logic cannot drift
apart.

An example (a text note):

```json
{
  "schema": 1,
  "eventId": "e3b7a0f2-8c4d-4e5a-9b1c-2d3e4f5a6b7c",
  "type": "note",
  "createdAt": "2026-06-03T18:24:07.412Z",
  "tzOffsetMin": -420,
  "tripId": "sf-june-2026",
  "streamSessionId": null,
  "text": "Moscone West is buzzing",
  "meta": { "device": { "idfv": "D1A2B3C4-E5F6-4A5B-8C9D-0E1F2A3B4C5D" } },
  "seq": "01JZ8M2T4YV9QW3R5T7X9A1B2C",
  "receivedAt": "2026-06-03T18:24:09.001Z"
}
```

Two fields are server-stamped at receipt: `seq` (a ULID — a 26-character
identifier that sorts by creation time) and `receivedAt`. Everything else is
client-authored, and the device's `createdAt` — not `receivedAt` — is
authoritative for ordering. Coordinates, when an event has them, ride inside
`meta`; `geoOf` in [src/envelope.ts](src/envelope.ts) reads them under either
the canonical keys (`lat`/`lon`/`alt`/`hAcc`) or the names the v0.1.0 app
inherited from CoreLocation, Apple's location framework
(`latitude`/`longitude`/`altitude`/`horizontalAccuracy`).

### The 17 event types

`type` is one of 17 values (`CANONICAL_TYPES` in
[src/schema.ts](src/schema.ts)):

- **Captures**: `note`, `location`, `location_stream`, `photo`, `video`,
  `audio`, `sensor_snapshot`, `bluetooth`, `llm_exchange`.
- **Trip lifecycle**: `trip_start`, `trip_end`, `trip_summary`, plus
  `trip_pause` / `trip_resume` (intentional-silence markers: a paused span is
  deliberate quiet, not a data gap).
- **Derived and system**: `stay` (a detected stop at one place), `bot_reply`
  (the assistant's answer to an `@bot` question), `workout` (an Apple Watch /
  HealthKit-shaped capture).

Three of these — `workout`, `trip_pause`, `trip_resume` — are **reserved
types**: every consumer already handles them, but nothing emits them yet. The
iOS app's event enum
([app/BasicEventProducer/Models/EventKind.swift](../../app/BasicEventProducer/Models/EventKind.swift))
stops at `tripSummary`. They are in the enum now so that adding a producer
later is a client-only change.

## The v0.1.0 legacy wire shape and the golden fixtures

The first shipped iPhone app (v0.1.0) sends a different, flatter shape to the
`/v1/produce` endpoint, and accepting that shape forever is a hard project
invariant — installed phones cannot be forced to upgrade. The shape is
`{id, type, createdAt, text?, metadata?, blob?}`, with any binary attachment
sent as a multipart part named `blob` and with the app's original type names
(`locationStream`, `sensorSnapshot`, `llm` instead of `location_stream`,
`sensor_snapshot`, `llm_exchange`). It is modeled by `legacyEnvelopeSchema` in
[src/schema.ts](src/schema.ts).

Example, trimmed from a real capture:

```json
{
  "id": "1F2E3D4C-5B6A-4978-8695-A4B3C2D1E0F9",
  "type": "photo",
  "createdAt": "2026-06-03T20:26:33.187Z",
  "text": "@bot what do you think of this place?",
  "metadata": { "width": 4032, "height": 3024, "device": { "idfv": "D1A2B3C4-..." } },
  "blob": { "field": "blob", "filename": "5B6C7D8E-....jpg", "mimeType": "image/jpeg", "byteCount": 2148377 }
}
```

The [fixtures/](fixtures/) folder holds golden captures of what the shipped
app actually sends: [legacy-note.json](fixtures/legacy-note.json),
[legacy-location.json](fixtures/legacy-location.json),
[legacy-location-stream.json](fixtures/legacy-location-stream.json), and
[legacy-photo.json](fixtures/legacy-photo.json). These fixtures — not any
document — are the normative definition of the wire shape, because they were
recorded from the app that is already on the phone. The product requirements
document ([docs/PRD.md](../../docs/PRD.md) §3.2) is normative for the
canonical envelope; the fixtures are normative for what v0.1.0 sends. Tests
that parse the fixtures are what proves the API keeps accepting old app
versions. Other workspaces can import them via the `@wos/shared/fixtures/*`
export.

## normalizeEnvelope: accepting both shapes

`normalizeEnvelope` in [src/envelope.ts](src/envelope.ts) is the single entry
point that turns either shape into a canonical envelope. A payload with a
`schema` key is parsed strictly as canonical; anything else must parse as the
legacy shape or the function throws `EnvelopeError` (whose message is written
to be safe to show verbatim in the app's error display).

For legacy payloads it synthesizes the missing canonical fields:

- **`eventId`** — the client's `id` (lowercased) if it is a valid UUID;
  otherwise `uuidFromSha256` from [src/ids.ts](src/ids.ts), a deterministic
  UUID built from the SHA-256 hash of the raw bytes of the event's JSON part
  (RFC 9562 version-8 layout). Deterministic matters: a retried upload or a
  re-run photo import hashes to the same bytes, gets the same ID, and is
  deduplicated downstream instead of appearing twice.
- **`createdAt`** — the envelope value, else `metadata.timestamp` if
  parseable, else the receipt time.
- **`tripId`** — the caller's active-trip window (the v0.1.0 app has no
  concept of trips).

It also returns the `blob` descriptor, if any, so the API can pair the JSON
with its binary multipart part.

## The Kafka module

[src/kafka.ts](src/kafka.ts) is the only place Kafka is spoken to. The topic
names are constants (`TOPICS`):

| Constant | Topic | Carries |
|---|---|---|
| `TOPICS.events` | `wos.events.v1` | Every accepted event — the single path between ingest and all consumers |
| `TOPICS.derived` | `wos.derived.v1` | Derived events, such as detected stays |
| `TOPICS.botJobs` | `wos.bot.jobs.v1` | Queued `@bot` questions for the responder |
| `TOPICS.dlt` | `wos.events.dlt` | Reserved dead-letter name; nothing produces to it today — failed consumer batches are reported to the SQS queue `wos-events-dlt` instead, because Lambda's Kafka event source mappings cannot dead-letter to a Kafka topic |

Points a newcomer should know:

- **The producer is an idempotent singleton.** `getProducer` keeps one
  connected producer per Lambda container (Lambda reuses containers between
  invocations, so this avoids a reconnect per request). It is created with
  `idempotent: true` and sends with `acks: -1` (all replicas), so broker-side
  retries cannot duplicate a record. Delivery to consumers is still
  at-least-once — every consumer must be idempotent regardless.
- **The message key is the trip ID.** `messageKeyFor` uses `tripId`, falling
  back to the device identifier (`meta.device.idfv`), then the event ID.
  Kafka guarantees ordering only within a partition, and the key picks the
  partition — so one trip maps to one partition and events within a trip stay
  totally ordered, while different trips process in parallel.
- **Auth is decided by presence of credentials.** With
  `WOS_KAFKA_API_KEY`/`WOS_KAFKA_API_SECRET` set, connections use SASL/PLAIN
  over TLS (Confluent Cloud); without them, plaintext (local Redpanda).
- **`decodeKafkaEvent` decodes Lambda's event shape.** Consumers receive
  Kafka records through a Lambda "event source mapping" — an AWS-managed
  poller that batches records into a JSON event with base64-encoded keys and
  values and headers as arrays of byte-array maps. `decodeKafkaEvent`
  flattens that into plain `KafkaRecord` objects; `parseEnvelopeRecord` then
  validates each value against `envelopeSchema`, throwing on malformed
  records so they retry and eventually dead-letter.

## The graph client: one interface, two dialects

[src/graph.ts](src/graph.ts) hides which graph database is behind the system.
The `GraphClient` interface has three methods — `read`, `transaction`, and
`close` — and `createGraphClient(graphConfigFromEnv())` returns one of two
implementations based on `WOS_GRAPH_MODE`:

- **`aura` (default)** — Neo4j AuraDB, the managed Neo4j cloud service,
  reached over Bolt, Neo4j's binary wire protocol (`neo4j+s://…` URIs), via
  the official neo4j-driver. `read` runs inside `executeRead` (the server itself rejects
  writes there) and `transaction` inside `executeWrite`, one atomic managed
  transaction. The driver is configured with `disableLosslessIntegers` so
  queries return plain JavaScript numbers instead of the driver's Integer
  wrapper objects.
- **`neptune`** — Amazon Neptune's openCypher HTTP endpoint:
  `POST https://<cluster>:8182/openCypher`, each request signed with AWS
  SigV4 (the standard AWS request-signing scheme, service name
  `neptune-db`).

**Atomicity caveat.** Neptune's HTTP endpoint autocommits each statement, so
in `neptune` mode a `transaction` is really a sequence of independent
statements — a crash mid-transaction leaves some applied and some not. This
is accepted deliberately: because the Kafka message key is the trip ID, each
trip has exactly one writer at a time, so a partial transaction can only be
retried by the same consumer (whose graph writes are idempotent MERGE
operations), never interleaved with a concurrent writer.

One rule follows from supporting both: all queries must stay inside the
openCypher subset both databases support — no APOC (Neo4j's extension
procedure library).

## Tokens

[src/tokens.ts](src/tokens.ts) provides the credential primitives; the two
services that authenticate requests share them: the API and the MCP server
(MCP is the Model Context Protocol, the standard AI assistants use to call
external tools).

- **`TokenEntry`** is one stored credential:
  `{ hash, role: 'owner' | 'friend', label?, createdAt?, expiresAt? }`. The
  raw token is never stored — only its SHA-256 hex digest (`hashToken`).
  `createdAt`/`expiresAt` are optional so entries minted before those fields
  existed stay valid.
- **`mintToken`** returns 32 bytes of entropy as base64url.
- **`verifyToken`** hashes the presented token and compares it against every
  stored entry with `timingSafeEqual`, and keeps scanning even after a match.
  An early return would leak, through response timing, where in the list a
  token sits. Expired entries are skipped before the compare, which leaks
  nothing: expiry is a property of the stored entry, not of the presented
  secret.
- **`isExpired` fails closed.** An `expiresAt` that will not parse counts as
  expired — better to reject a valid token than honor a corrupted date.
- **`bearerFrom`** extracts the token from the `Authorization: Bearer` header,
  falling back to a `?token=` query parameter for MCP clients that cannot set
  headers.

The token *store* is not in this package. Entries live as JSON in the AWS SSM
Parameter Store parameter `/wos/tokens`, loaded by
[services/api/src/auth.ts](../../services/api/src/auth.ts) and
[services/mcp/src/auth.ts](../../services/mcp/src/auth.ts) and written by the
token-admin commands in `tools`. It is a plain `String` parameter — not
`SecureString`, not Secrets Manager — on purpose: the parameter contains only
SHA-256 hashes, which are useless to an attacker without the original tokens
(the hashes-in-SSM design is [docs/PRD.md](../../docs/PRD.md) §16.8), and a
standard-tier String parameter is free where Secrets Manager charges $0.40
per secret per month.

## Privacy zones

[src/zones.ts](src/zones.ts) implements the geometry behind a project
invariant: friend-facing surfaces never expose coordinates near the owner's
home or lodging. A `PrivacyZone` is:

- a **circle** — `center` plus `radiusM` (default 400 m) — which is
  **required**, because the shipped v0.1.0 app only understands circles;
- an optional **polygon** ring (vertices in `[lon, lat]` order, matching
  GeoJSON) that refines the zone to an exact neighborhood boundary;
- an optional **`maskTo`** point — a decoy location.

When a polygon is present, servers test against the polygon while old clients
fall back to the bounding circle and over-drop. That asymmetry is the design:
degraded behavior errs private instead of leaking.

`zoneVerdict(lat, lon, zones)` tells an exit layer (the publisher, the MCP
server, the live page generator) what to do with a coordinate:

- `{ kind: 'clear' }` — publish as-is.
- `{ kind: 'drop', zone }` — suppress it entirely. A zone without `maskTo`
  drops; the gap in the published track is the feature.
- `{ kind: 'mask', zone, lat, lon }` — replace it with the zone's decoy
  point.

Two resolution rules matter. **Drop beats mask**: if a point is inside
several overlapping zones and any of them has no `maskTo`, the point is
dropped — the strictest zone wins. And **the mask target is never
re-scrubbed**: a coordinate that equals some zone's `maskTo` point is always
`clear`, even when it sits inside a zone, because the decoy is a location the
owner deliberately publishes. The real fixture
[fixtures/zone-west-end.json](fixtures/zone-west-end.json) shows the pattern:
a polygon around Boston's West End inside an 800 m circle, masking everything
in it to the North Station commuter rail platform. Boundary points count as
inside (a tolerance of about 0.1 mm pushes ambiguity toward dropping), and
zone IDs must be UUIDs — the shipped app rejects the entire zone list if any
ID is not one.

## resolveSecretEnv: secrets at cold start, not at deploy

[src/secrets.ts](src/secrets.ts) exists because of a concrete failure. The
original design injected secret values into Lambda environment variables with
CloudFormation dynamic references (`{{resolve:secretsmanager:…}}`). Those
references only re-resolve when the function's `Environment` property
changes in a deploy — so when a secret's value was corrected after the first
deploy, the MCP and both publisher Lambda functions kept running with the
placeholder Aura credentials through several subsequent deploys (found and
fixed July 5, 2026).

The replacement: Lambda environment variables carry secret **ARNs** (AWS
resource identifiers), never values. At cold start each service calls
`resolveSecretEnv`, which fetches each of the five recognized
`WOS_*_SECRET_ARN` variables from
Secrets Manager and materializes the plain value variables the
config-from-env readers already understand — `WOS_KAFKA_SECRET_ARN` fills
`WOS_KAFKA_API_KEY`/`WOS_KAFKA_API_SECRET`, `WOS_GRAPH_SECRET_ARN` fills the
`WOS_GRAPH_*` trio, and three raw-string secrets fill `WOS_ORIGIN_VERIFY`,
`ANTHROPIC_API_KEY`, and `WOS_OWNER_TOKEN`. Values are cached for five
minutes per container, and **inline values always win**: if a plain variable
is already set, the ARN is not fetched, which is how local development and
tests run with no AWS access at all.

## Configuration

| Variable | Used by | Meaning |
|---|---|---|
| `WOS_KAFKA_BROKERS` | [src/kafka.ts](src/kafka.ts) | Required for Kafka use. Comma-separated bootstrap servers. |
| `WOS_KAFKA_API_KEY` / `WOS_KAFKA_API_SECRET` | [src/kafka.ts](src/kafka.ts) | Confluent credentials. Present: SASL/PLAIN over TLS. Absent: plaintext (local Redpanda). |
| `WOS_KAFKA_CLIENT_ID` | [src/kafka.ts](src/kafka.ts) | Optional; defaults to `wos`. |
| `WOS_GRAPH_MODE` | [src/graph.ts](src/graph.ts) | `aura` (default) or `neptune`. |
| `WOS_GRAPH_URI` / `WOS_GRAPH_USER` / `WOS_GRAPH_PASSWORD` / `WOS_GRAPH_DATABASE` | [src/graph.ts](src/graph.ts) | Aura mode. URI required; user defaults to `neo4j`; database optional. |
| `WOS_NEPTUNE_ENDPOINT` | [src/graph.ts](src/graph.ts) | Neptune mode: `https://<cluster>:8182`. |
| `AWS_REGION` | [src/graph.ts](src/graph.ts) | Neptune SigV4 region; defaults to `us-east-1`. |
| `WOS_KAFKA_SECRET_ARN` | [src/secrets.ts](src/secrets.ts) | JSON secret; `username`/`password` keys fill the Kafka credentials. |
| `WOS_GRAPH_SECRET_ARN` | [src/secrets.ts](src/secrets.ts) | JSON secret; `uri`/`username`/`password` keys fill the graph variables. |
| `WOS_ORIGIN_VERIFY_SECRET_ARN` | [src/secrets.ts](src/secrets.ts) | Raw string secret; fills `WOS_ORIGIN_VERIFY`. |
| `WOS_ANTHROPIC_SECRET_ARN` | [src/secrets.ts](src/secrets.ts) | Raw string secret; fills `ANTHROPIC_API_KEY`. |
| `WOS_OWNER_TOKEN_SECRET_ARN` | [src/secrets.ts](src/secrets.ts) | Raw string secret; fills `WOS_OWNER_TOKEN`. |

In deployed Lambdas the CDK stacks under `infra/lib` set the `*_SECRET_ARN`
variables. Locally, set the plain variables directly.

## How to test

`npm test -w services/shared` runs everything with vitest. Coverage gates are
CI-blocking ([vitest.config.ts](vitest.config.ts)): 80% of lines overall, and
100% branch coverage on [src/envelope.ts](src/envelope.ts) — the module where
a silent bug would corrupt every event.

Two suites are integration tests that start real dependencies in Docker
containers (via testcontainers) and **self-skip when Docker is not running**
(`describe.skipIf(!dockerUp)`), so the rest of the suite always runs:

- [test/kafka.int.test.ts](test/kafka.int.test.ts) — a real produce/consume
  round trip against a Redpanda container (a Kafka-compatible broker; the
  first image pull takes several minutes).
- [test/graph.test.ts](test/graph.test.ts) — the Aura client against a
  `neo4j:5` container. Test nodes carry `test-`-prefixed keys and are removed
  in teardown. This suite always starts its own container; running graph
  tests against an external Neo4j via `WOS_GRAPH_URI` is an option of the
  graph-writer test harness that the graph-writer, publisher, and MCP suites
  share, not of this one.

Nothing here touches AWS: the Neptune client and the Secrets Manager resolver
are tested with mocks.

## Module map

| Path | What it provides |
|---|---|
| [src/index.ts](src/index.ts) | Barrel file re-exporting the public surface. |
| [src/schema.ts](src/schema.ts) | `envelopeSchema`, `legacyEnvelopeSchema`, the 17-type enum, the legacy type map, `SEQ_RE`. |
| [src/envelope.ts](src/envelope.ts) | `normalizeEnvelope`, `EnvelopeError`, `geoOf`, `isBotTrigger`/`isBotEvent` (`@bot` detection), `localDayOf` (trip-local day bucketing). |
| [src/kafka.ts](src/kafka.ts) | `TOPICS`, `kafkaConfigFromEnv`, `getProducer`, `messageKeyFor`, `produceEnvelopes`, `decodeKafkaEvent`, `parseEnvelopeRecord`. |
| [src/graph.ts](src/graph.ts) | `graphConfigFromEnv`, `createGraphClient`, the `GraphClient` interface. |
| [src/tokens.ts](src/tokens.ts) | `TokenEntry`, `mintToken`, `hashToken`, `isExpired`, `verifyToken`, `bearerFrom`. |
| [src/zones.ts](src/zones.ts) | `zoneSchema`/`zoneListSchema`, `pointInZone`, `pointInAnyZone`, `zoneVerdict`. |
| [src/secrets.ts](src/secrets.ts) | `resolveSecretString`, `resolveSecretEnv`, `resetSecretCache`. |
| [src/ids.ts](src/ids.ts) | `uuidFromSha256`, `newSeq` (receipt ULIDs), `isSeq`. |
| [src/geo.ts](src/geo.ts) | `haversineMeters` great-circle distance. |
| [src/logger.ts](src/logger.ts) | `createLogger(component)` — one JSON object per log line, shared by all services. |
| [fixtures/](fixtures/) | Golden v0.1.0 captures and a real privacy zone. |

For the full event-flow picture, start at the repository root
[README](../../README.md) and [docs/PRD.md](../../docs/PRD.md) §2–§3.
