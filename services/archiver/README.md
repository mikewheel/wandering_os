# Archiver

The archiver turns the Kafka event bus into a permanent record. It is a single small AWS Lambda function (a serverless function invoked per batch of input) that reads every event published to the `wos.events.v1` topic and writes each one to Amazon S3 as its own JSON file. That S3 bucket — not the graph database, not DynamoDB — is Wandering OS's system of record: everything downstream, including the whole graph, can be rebuilt from it with `just replay`.

## How it fits

Wandering OS moves data in one direction. The iOS app posts events to the ingest API; the API publishes each accepted event to the Kafka topic `wos.events.v1` (Kafka is the message bus; a topic is a named, append-only log of messages); independent consumers then read that topic. The archiver is the first and simplest of those consumers. It runs in its own consumer group, `wos-archiver`, so it keeps its own read position — a stall or bug in any other consumer (such as the graph-writer) never blocks archiving, and vice versa.

The function never opens a Kafka connection itself. An AWS Lambda **event source mapping** — a managed poller that reads Kafka on the function's behalf — authenticates to Confluent Cloud (the hosted Kafka provider) with a Secrets Manager credential and invokes the handler with batches of up to 100 records, starting from the earliest retained offset ([infra/lib/kafka-consumer.ts](../../infra/lib/kafka-consumer.ts)).

**Consumes**

- Kafka topic `wos.events.v1`, consumer group `wos-archiver`. Message values are the canonical event envelope defined by the zod schemas in [services/shared/src/schema.ts](../shared/src/schema.ts) (zod is a TypeScript runtime-validation library; those schemas are the single event contract for the whole system).

**Produces**

- One S3 object per event in the archive bucket: `events/YYYY/MM/DD/<eventId>/event.json` (layout below).
- Two fields on the event's row in the DynamoDB ledger table: `archivedAt` and `s3EventKey` (stamping below).

**Failure path**

- The SQS queue `wos-events-dlt` (dead letters, below).

**Environment variables** (set by the CDK stack; nothing else is configurable):

| Variable | Meaning |
| --- | --- |
| `WOS_ARCHIVE_BUCKET` | S3 bucket that holds the permanent archive |
| `WOS_LEDGER_TABLE` | DynamoDB table where per-event status fields live |

**Commands**

- Test: `cd services/archiver && npm test` (vitest; the S3 and DynamoDB clients are mocked, so no AWS account or Docker is needed). From the repo root, `npm test --workspaces` runs it with everything else.
- Deploy: never by hand. Merging to `main` runs CI only; shipping is a manual run of the `backend-deploy` GitHub Actions workflow (since July 2026 merges no longer deploy on their own). The first-ever deploy of an account uses the `just bootstrap-*` recipes described in [docs/GETTING_STARTED.md](../../docs/GETTING_STARTED.md). The archiver's infrastructure — the function, its event source mapping, and the dead-letter queue — is defined in [infra/lib/bus-stack.ts](../../infra/lib/bus-stack.ts).

The entire service is one file, [src/handler.ts](src/handler.ts), plus one test file, [test/handler.test.ts](test/handler.test.ts). That is deliberate: the archiver's value is that it is too simple to fail in interesting ways.

## Archive key layout

Each event becomes one S3 object:

```
events/{yyyy}/{mm}/{dd}/{eventId}/event.json
```

The date is the **calendar day of the device's `createdAt` timestamp** — the moment of capture — not the day the event reached the server ([src/handler.ts](src/handler.ts), `archiveKeyFor` takes the date portion of the ISO string; the shipped app always sends UTC timestamps, so in practice this is the UTC capture day). Device capture time is authoritative for ordering everywhere in this system, so an event captured offline on June 3 and uploaded June 5 still lands under June 3.

A concrete example. This envelope arrives on `wos.events.v1`:

```json
{
  "schema": 1,
  "eventId": "1f2e3d4c-5b6a-4978-8695-a4b3c2d1e0f9",
  "type": "photo",
  "createdAt": "2026-06-03T20:26:33.187Z",
  "tzOffsetMin": -420,
  "tripId": "sf-jun-2026",
  "streamSessionId": null,
  "text": "@bot what do you think of this place?",
  "meta": { "s3Key": "assets/1f2e3d4c-5b6a-4978-8695-a4b3c2d1e0f9/attachment.jpg", "mime": "image/jpeg", "bytes": 2148377 },
  "seq": "01JXYZABCDEF1234567890ABCD",
  "receivedAt": "2026-06-03T20:26:34.001Z"
}
```

The archiver writes it, verbatim and with `ContentType: application/json`, to:

```
events/2026/06/03/1f2e3d4c-5b6a-4978-8695-a4b3c2d1e0f9/event.json
```

Note that binary attachments are **not** in this bucket. The ingest API stores them in the separate assets bucket before the event ever reaches Kafka; the envelope carries only the pointer (`meta.s3Key`). The archive holds the envelopes.

This layout is what [tools/src/replay.ts](../../tools/src/replay.ts) (`just replay`) reads back: it lists every `events/**/event.json`, validates each against the shared envelope schema, and re-produces them to `wos.events.v1` in original receipt order to rebuild the graph.

## Idempotency

Kafka delivery to Lambda is at-least-once: the same record can be delivered more than once (retries, consumer rebalances, replays). The archiver's answer is that the S3 key is a pure function of the envelope — same event, same key, same bytes — so a duplicate delivery is a clean overwrite of an identical object, not an error and not a second copy. The test suite pins this behavior ([test/handler.test.ts](test/handler.test.ts), "duplicate delivery is a clean overwrite, not an error (at-least-once)").

The same property makes replays safe: `just replay` re-produces archived events onto the live topic, and no consumer filters replayed records out, so they flow through the archiver again and overwrite themselves in place.

Within a batch, the handler parses every record **before** writing anything. A malformed ("poison") record therefore fails the whole batch before any partial writes, the event source mapping retries it, and a persistently failing batch is eventually routed to the dead-letter queue rather than being silently skipped.

## Ledger stamping

The DynamoDB ledger table holds one row per event (`pk = EV#<eventId>`, `sk = META`), created by the ingest API when the event is accepted. After a successful S3 write, the archiver stamps two fields onto that row:

```json
{ "archivedAt": "2026-06-03T20:26:35.120Z", "s3EventKey": "events/2026/06/03/1f2e3d4c-5b6a-4978-8695-a4b3c2d1e0f9/event.json" }
```

Field ownership is strict and deliberate: the produce pipeline owns `status`, the graph-writer owns `graphedAt`, and the archiver owns only `archivedAt` and `s3EventKey`. Each writer's update expression touches only its own fields, so all three can stamp the same row concurrently without clobbering each other's progress markers ([src/handler.ts](src/handler.ts)). The stamp is also conditioned on the row still existing (`ConditionExpression: attribute_exists(pk)`, added July 2026): a late stamp aimed at a row that has since been deleted is dropped and logged rather than re-creating the row, while any other DynamoDB error still fails the batch so it retries — see [Known issues](#known-issues) for the history. The stamp is how an operator answers "did event X make it to S3, and where?" with one DynamoDB read instead of an S3 search.

## Dead letters: the `wos-events-dlt` queue

If a batch keeps failing — in practice, a record that does not parse as a valid envelope — the event source mapping gives up retrying and sends a failure notice to the SQS queue `wos-events-dlt` (SQS is AWS's hosted message queue; a dead-letter queue is where undeliverable work is parked for a human). The queue is defined in [infra/lib/bus-stack.ts](../../infra/lib/bus-stack.ts) with **14-day message retention**, and it is shared by all Kafka consumers on the bus, not just the archiver.

Two things to know when triaging it:

- The SQS message contains **metadata about the failed batch** — topic, partition, offset range — not the event payloads themselves. To see the actual record you must read it back from the Kafka topic (within its retention window). The 14-day SQS retention is the deadline for doing that.
- You will not need to notice on your own: a CloudWatch alarm (`DltDepthAlarm`) fires once the queue depth reaches 1 message.

A naming footnote: [services/shared/src/kafka.ts](../shared/src/kafka.ts) declares a Kafka topic name `wos.events.dlt`, but nothing produces to or consumes from it. Lambda's Kafka event source mappings can only dead-letter to SQS, SNS, or S3 — not to another Kafka topic — so the SQS queue `wos-events-dlt` is the real dead-letter path.

## Known issues

- **Fixed (July 2026): late stamps could re-create deleted ledger rows.** The `archivedAt`/`s3EventKey` stamp used to be an unconditioned DynamoDB `UpdateCommand`, and in DynamoDB an unconditioned update creates the item if it does not exist. The CI smoke test deletes its ledger row as soon as `graphedAt` appears, but the archiver is an independent consumer and could stamp after that delete — re-creating a partial "zombie" row holding only `pk`, `sk`, `archivedAt`, and `s3EventKey`. This was harmless (no data was corrupted; the S3 object itself was correct), but such rows did turn up when browsing the table: exactly one existed in the live table and was deleted by hand on July 6, 2026. The stamp in [src/handler.ts](src/handler.ts) is now conditioned on `attribute_exists(pk)` and a conditional-check failure is swallowed, so late stamps of deleted rows are dropped. The deployed function still runs the unconditioned update until the next backend deploy is dispatched.

## Where to look next

- [services/shared](../shared) — the envelope schema, Kafka topic names, and the record-decoding helpers this service imports. The contract lives there, never here.
- [infra/lib/bus-stack.ts](../../infra/lib/bus-stack.ts) — the CDK stack that wires the function, the Confluent credentials secret, the dead-letter queue, and its depth alarm. The shared consumer construct in [infra/lib/kafka-consumer.ts](../../infra/lib/kafka-consumer.ts) also attaches a consumer-lag alarm to every Kafka consumer.
- [tools/src/replay.ts](../../tools/src/replay.ts) — the reader side of the archive: `just replay` rebuilds the graph from these S3 objects.
- [docs/PRD.md](../../docs/PRD.md) §5.5 — the product-requirements section this service implements.
