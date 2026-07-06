# Responder — the trip chat bot (and a working example of calling an LLM)

The responder is the service that answers when the phone user writes a note
starting with `@bot`. It is an AWS Lambda function (code that runs on demand,
no server to manage) that gathers recent trip history from the graph database,
optionally downloads and shrinks an attached photo, asks Claude (Anthropic's
large language model) for a short travel-companion reply, and delivers that
reply back to the phone. A special `@bot interview` command skips the model
entirely and instead asks the user one templated question about the biggest
hole in their trip record.

This README doubles as a walkthrough of how to build an LLM chat feature:
every step of the loop is linked to the file that implements it. The service
is deployed and integration-tested, but it has not yet run in production — no
real `@bot` message has flowed through the live pipeline.

![Responder architecture: Kafka job in, graph/S3/DynamoDB context, Anthropic call, reply out through the produce API](../../docs/diagrams/ai-bot-llm.svg)

Diagram index, sources, and editable Lucid versions: [docs/diagrams](../../docs/diagrams/README.md)

## Interface at a glance

| Direction | What | Details |
|---|---|---|
| Consumes | Kafka topic `wos.bot.jobs.v1` | Consumer group `wos-responder`. A Kafka topic is a named, ordered message log; Lambda reads it via an event source mapping (AWS polls the topic and invokes the function with batches). |
| Reads | Graph database | Read-only openCypher queries via [`services/shared/src/graph.ts`](../shared/src/graph.ts) (Neo4j AuraDB by default). |
| Reads | S3 assets bucket (`WOS_ASSETS_BUCKET`) | Photo attachments at `assets/<eventId>/attachment.<ext>` (`.jpg` for the app's photos). |
| Reads/writes | DynamoDB inbox table (`WOS_INBOX_TABLE`) | Reply cards for the phone, the daily spend counter, and already-asked interview questions. |
| Reads | DynamoDB zones table (`WOS_ZONES_TABLE`) | Privacy zones used to scrub coordinates before prompting. |
| Calls | Anthropic Messages API | Model `claude-sonnet-5` by default; see [The model call](#step-3--the-model-call) below. |
| Produces | `POST /v1/produce` | The reply is a normal `bot_reply` event sent through the same HTTP front door as the phone's events. |

Build and test:

```sh
cd services/responder
npm test            # vitest — no AWS, no Docker, no real API key needed
npm run typecheck
```

There is no local end-to-end runner for this service. Merging to main runs
CI only; shipping is a manual run of the `backend-deploy` GitHub Actions
workflow (first deploy via the `just bootstrap-*` scripts). Running it for
real needs AWS, Confluent Kafka, the graph database, and a funded Anthropic
API key.

## The full loop

### Step 1 — a job arrives from Kafka

The responder never watches the main event stream itself. The graph-writer
service (the consumer that builds the trip graph) checks each inbound event:
if its text starts with `@bot` and its type is not `bot_reply` (the check is
`isBotEvent` in [`services/shared/src/envelope.ts`](../shared/src/envelope.ts)),
it republishes the full event envelope to the topic `wos.bot.jobs.v1`
([`services/graph-writer/src/writer.ts`](../graph-writer/src/writer.ts)).
So the payload the responder receives is the asking event itself, unchanged —
for example:

```json
{
  "schema": 1,
  "eventId": "0197d2a6-0000-4000-8000-000000000042",
  "type": "photo",
  "createdAt": "2026-06-28T20:55:00.000Z",
  "tzOffsetMin": -420,
  "tripId": "trip-1",
  "streamSessionId": null,
  "text": "@bot what do you think of this place?",
  "meta": { "s3Key": "assets/0197d2a6.../attachment.jpg", "mime": "image/jpeg", "lat": 37.7604, "lon": -122.4311 }
}
```

The Lambda entry point [`src/handler.ts`](src/handler.ts) decodes the Kafka
batch, wires up real dependencies on cold start (the first invocation of a
fresh Lambda container), and runs [`src/respond.ts`](src/respond.ts) once per
record. [`src/trigger.ts`](src/trigger.ts) parses the `@bot ...` text into a
mode: `reply` (call the model) or `interview` (no model — see
[Interview mode](#interview-mode-no-model-call)).

### Step 2 — context assembly

A language model only knows what you put in the request, so the responder
builds a compact text picture of the trip before asking for a reply:

- **Recent trail.** [`src/trip.ts`](src/trip.ts) runs read-only graph queries
  for the trip header and the last 20 events. [`src/context.ts`](src/context.ts)
  renders each event as one line and hard-caps the whole context at 16,000
  characters (roughly 4,000 tokens), dropping the oldest lines first:

  ```
  Trip: SF · Jun–Jul 2026 (live) — started 2026-06-27

  Recent captures (oldest first):
  [13:26 photo] "Tiny shop" @ 37.762,-122.435

  Latest message from Mike:
  [13:55 photo] "@bot what do you think of this place?" @ 37.760,-122.431
  ```

- **Privacy scrub.** Before rendering, coordinates inside a privacy zone are
  dropped or moved to the zone's decoy point
  ([`src/respond.ts`](src/respond.ts), `scrubContextCoords`). The reply text
  is published and visible to friends, so the model must never see a
  coordinate it should not repeat.

- **The photo.** If the asking event has an image attachment,
  [`src/images.ts`](src/images.ts) downloads it from the S3 assets bucket,
  bakes in the EXIF rotation, and downscales the longest edge to at most
  1,568 pixels as a base64 JPEG. That limit was the resolution cap of earlier
  Claude models; current models accept larger images (up to 2,576 px as of
  July 2026), so today the cap simply bounds upload size and image-token
  cost.

### Step 3 — the model call

The actual LLM call lives in [`src/provider.ts`](src/provider.ts) and is
about 20 lines. It uses Anthropic's official `@anthropic-ai/sdk` and its
Messages API — one HTTP request in, one reply out; the API keeps no state
between calls:

```ts
const response = await client.messages.create({
  model,            // 'claude-sonnet-5' by default; override with WOS_MODEL
  max_tokens: 600,  // hard ceiling on the reply length
  system,           // the fixed instructions below
  messages: [{ role: 'user', content }],  // [imageBlock?, textBlock]
})
```

The **system prompt** — the standing instructions that frame every reply — is
a constant in [`src/respond.ts`](src/respond.ts), verbatim:

> You are the traveling companion riding along in Mike's field-logging app.
> You see his recent trail of captures. Reply to his latest message in 2–5
> sentences: concrete, curious, grounded ONLY in the provided events and
> image. Never invent facts about the location. No headers, no bullets.
> Never repeat raw GPS coordinates in your reply.

The last sentence is a privacy addition that backs up the coordinate scrub
from step 2.

The single user message is a list of **content blocks**. When there is a
photo, the image block goes first, then the text block with the rendered
context:

```json
[
  { "type": "image", "source": { "type": "base64", "media_type": "image/jpeg", "data": "<base64>" } },
  { "type": "text", "text": "Trip: SF · Jun–Jul 2026 (live) ..." }
]
```

The response comes back as content blocks too; the provider joins the text
blocks and throws if the model returned no text (a thrown error fails the
Lambda invocation, the event source mapping retries the batch, and after
repeated failures the batch metadata lands in an SQS dead-letter queue —
nothing is silently dropped).

**Where the API key comes from.** The Lambda's environment carries only the
Secrets Manager ARN (`WOS_ANTHROPIC_SECRET_ARN`), never the key itself. At
cold start, `resolveSecretEnv`
([`services/shared/src/secrets.ts`](../shared/src/secrets.ts)) fetches the
secret value into `ANTHROPIC_API_KEY`. Resolving at runtime instead of
deploy time means rotating the key is just a secret write — no redeploy.

### Step 4 — the reply path

The reply is packaged as a normal event envelope — `type: "bot_reply"`, with
`meta.replyTo` pointing at the question — and delivered twice, by
[`src/emit.ts`](src/emit.ts):

1. **Back through the front door.** The envelope is `POST`ed to the same
   `/v1/produce` HTTP endpoint the phone uses, as a multipart form with the
   responder's own owner token in the `Authorization` header (a dedicated
   bearer token minted with `just mint-token` and stored in Secrets Manager).
   This is deliberate: events through Kafka are the only write path in this
   system, so the bot's reply gets archived to S3, graphed, and published
   exactly like a phone-authored event.
2. **An inbox row for the phone.** An item
   `{pk: 'INBOX', sk: <receipt seq>, envelope, ttl}` with a 30-day expiry is
   written to the DynamoDB inbox table. The sort key is the ULID `seq` the
   produce API assigned the reply at receipt and echoed in its `202`
   response — stable across redeliveries (a duplicate produce echoes the
   original `seq`), so a retried job overwrites the same row instead of
   adding a second reply card (fixed July 2026, see
   [Known issues](#known-issues)). A produce response without a valid `seq`
   throws, so the batch retries — the emitter never falls back to a fresh
   key. The iOS app polls
   `GET /v1/consume?cursor=<ulid>` ([`services/api/src/consume.ts`](../api/src/consume.ts))
   on foreground, shortly after each send, and every 2 minutes during an
   active trip.

### Step 5 — guardrails

LLM calls cost money and Kafka delivers at-least-once, so three guards wrap
the loop:

- **Daily spend cap.** Before calling the model, the responder reserves a
  slot in an atomic DynamoDB counter ([`src/cap.ts`](src/cap.ts)):
  `{pk: 'BOTCAP', sk: '2026-07-02', n: 7}` with the condition `n < cap`. The
  cap is `WOS_BOT_DAILY_CAP` (30 replies per UTC day by default). Reserving
  *before* the call means a crash-and-retry loop burns slots, never budget.
- **Loop protection.** If a `bot_reply` event somehow lands on the jobs topic,
  [`src/respond.ts`](src/respond.ts) skips it before even checking the cap —
  the bot can never talk to itself, and a bad job cannot drain the day's
  budget. This backs up the bus-level check in graph-writer.
- **Deterministic reply id.** The reply's `eventId` is
  `uuidFromSha256('bot-reply:' + asking.eventId)`. If the same job is
  delivered again (or the Lambda crashes between the produce call and the
  inbox write), the retry produces the same reply event — identical apart
  from a fresh `createdAt` — so the produce API's ledger, which dedupes on
  `eventId`, answers `duplicate: true` with the original receipt `seq`, and
  nothing is double-counted downstream: the inbox put keys on that `seq`, so
  the retry overwrites the same row. The duplicate-delivery test in
  [`test/handler.test.ts`](test/handler.test.ts) asserts the same job
  processed twice leaves exactly one inbox row.

### Interview mode (no model call)

`@bot interview` never calls the model. Instead, [`src/gaps.ts`](src/gaps.ts)
scans the whole trip for holes in the record and asks one deterministic,
templated question — zero model spend (though each interview reply still
consumes one slot of the daily reply cap), and repeated asks walk down the
list:

- **What counts as a gap:** a silence longer than 90 minutes between
  consecutive events, or a jump of more than 2 km between consecutive GPS
  fixes with nothing captured in between. Gaps are ranked largest-first.
- **What suppresses a gap:** a `trip_pause`/`trip_resume` pair marks the
  silence as deliberate, and a `workout` event between two distant fixes
  explains the jump (a swim is a capture, not a hole). Note these three event
  types are reserved — every consumer handles them, but no client emits them
  yet.
- **Never ask twice:** each interview reply carries the gap's bounds as
  `meta.gapStart`/`meta.gapEnd`. Already-asked gaps are recovered from the
  graph *and* from the responder's own inbox writes
  ([`src/trip.ts`](src/trip.ts), [`src/emit.ts`](src/emit.ts)) — two sources
  because a just-asked gap reaches the graph only after its reply has flowed
  through Kafka and the graph-writer; the inbox copy covers that lag.

A typical question: *"You went quiet between the photo "Ferry building" at
11:04 and the note "Ramen was worth it" at 13:40 — where did those 2 h 36 min
go?"*

## Concepts, one sentence each

- **System prompt** — standing instructions sent with every request that set
  the model's role and rules, separate from the user's message.
- **max_tokens** — the hard upper limit on how much text the model may
  generate in one response (a token is roughly three-quarters of a word).
- **Vision block** — an image sent as a content block (here base64 JPEG)
  inside the user message, so the model can look at the photo alongside the
  text.
- **Provider seam** — the small interface (`ReplyProvider` in
  [`src/provider.ts`](src/provider.ts)) that isolates the Anthropic SDK, so
  tests can mock the model and a different backend (for example AWS Bedrock)
  could be swapped in.

## Testing

`npm test` runs vitest with everything external mocked — the suite never
calls the real Anthropic API and needs no AWS account:

- The Anthropic SDK is replaced with `vi.mock('@anthropic-ai/sdk', ...)`
  ([`test/provider.test.ts`](test/provider.test.ts)), asserting the exact
  request shape: model id, `max_tokens: 600`, system prompt, and image-block
  ordering.
- DynamoDB and S3 are mocked with `aws-sdk-client-mock`; the graph is a fake
  read function; `fetch` is a stub. The image tests generate real JPEGs in
  memory with sharp.
- Coverage gate: 80% lines ([`vitest.config.ts`](vitest.config.ts)),
  CI-blocking.

The full loop (Kafka job in, produce call and inbox write out) is
integration-tested this way; it has not yet been exercised in production.

## Known issues

- **Fixed (July 2026): a redelivered job could show the same reply twice on
  the phone.** The reply *event* was always idempotent (deterministic
  `eventId`; produce answers `duplicate: true`), but the inbox write in
  [`src/emit.ts`](src/emit.ts) used a fresh ULID sort key on every emit, so
  a redelivered Kafka job re-wrote the same reply as a new inbox row and the
  phone rendered two cards. The sort key is now the reply's ledger receipt
  `seq`, echoed by `POST /v1/produce` — stable across redeliveries yet still
  a ULID, so `GET /v1/consume`'s cursor paging keeps working — and the
  retried put overwrites the same row. A produce response without a valid
  `seq` throws (the batch retries) rather than falling back to a fresh key.
  Never observed in production, because the responder has not run there yet.

## Configuration

| Variable | Meaning | Default / source |
|---|---|---|
| `WOS_ANTHROPIC_SECRET_ARN` | Secrets Manager ARN of the Anthropic API key; resolved into `ANTHROPIC_API_KEY` at cold start | Set by the `WosBotStack` CDK stack; value filled in after deploy |
| `WOS_MODEL` | Model id override (e.g. `claude-haiku-4-5` for cost) | `claude-sonnet-5` in code ([`src/provider.ts`](src/provider.ts)); not set by the stack |
| `WOS_BOT_DAILY_CAP` | Replies per UTC day | Stack sets 30; code default also 30 |
| `WOS_PRODUCE_URL` | Full URL of `POST /v1/produce` | From the API stack |
| `WOS_OWNER_TOKEN_SECRET_ARN` | ARN of the responder's owner bearer token; resolved into `WOS_OWNER_TOKEN` | Secret created by `WosBotStack`; minted with `just mint-token` |
| `WOS_INBOX_TABLE` / `WOS_ASSETS_BUCKET` / `WOS_ZONES_TABLE` | Inbox table, photo bucket, privacy zones | Core stack |
| `WOS_GRAPH_MODE` + graph connection vars | `aura` (default) or `neptune` | Mode set by `WosBotStack` from the deploy config; the connection secret ARN comes from the graph stack |

Infrastructure lives in [`infra/lib/bot-stack.ts`](../../infra/lib/bot-stack.ts)
(the Lambda, its Kafka event source mapping, both secrets, IAM grants) and the
shared consumer construct
[`infra/lib/kafka-consumer.ts`](../../infra/lib/kafka-consumer.ts) (wires the
SQS dead-letter queue, creates the CloudWatch OffsetLag alarm, and stages the
sharp native binaries).

## Where to look next

- Event contract (zod schemas, the envelope shape): [`services/shared`](../shared)
- The produce API that accepts the reply: [`services/api`](../api)
- The graph-writer that triggers the job: [`services/graph-writer`](../graph-writer)
- Product spec for the bot: `docs/PRD.md` §8 — note the PRD sketch predates
  the shipped model id and cap implementation; this README and the code are
  current.
