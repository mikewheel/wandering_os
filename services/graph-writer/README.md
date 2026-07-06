# graph-writer

The graph-writer is an AWS Lambda function (a small serverless program) that
reads every event off the Kafka event bus and projects it into a graph
database: trips, days, and two ordered chains of events. The graph is what the
rest of the system queries — the MCP server (the Model Context Protocol
endpoint that lets AI assistants ask about trips), the publishers that render
the trip pages, and any ad-hoc session in Cypher, the graph query language. It is a disposable
projection: the permanent record is the S3
archive, and the graph can always be rebuilt from it (see
[Replay](#replay-rebuilding-the-graph) below).

## Interface

Consumes:

| Source | Detail |
| --- | --- |
| Kafka topic `wos.events.v1` | Every accepted event from the phone, consumer group `wos-graph-writer`. |
| Kafka topic `wos.derived.v1` | `stay` events derived by the Apache Flink stream-processing job, consumer group `wos-graph-writer-derived` (each topic's event source mapping needs its own group — see [services/README.md](../README.md)). `live_stats.v1` records on this topic belong to the live-publisher and are skipped ([src/handler.ts](src/handler.ts)). |

Produces and writes:

| Target | Detail |
| --- | --- |
| Graph database | AuraDB (managed Neo4j) by default, Amazon Neptune as the alternative — always through the shared client in [services/shared/src/graph.ts](../shared/src/graph.ts). |
| DynamoDB ledger table | Per-event `graphedAt` marker, per-trip chain pointers, per-label counters ([src/ledger.ts](src/ledger.ts)). |
| Kafka topic `wos.bot.jobs.v1` | The original event envelope (the normalized event JSON), re-produced whenever an event's text starts with `@bot`. |
| SQS queue `wos-events-dlt` | Dead-letter destination for batches that keep failing. |

Build, test, run:

```sh
cd services/graph-writer
npm test           # vitest; integration tests need Docker (they self-skip without it)
npm run typecheck
```

Deployment is never by hand: merging to main runs CI only, and shipping is a
manual run of the `backend-deploy` GitHub Actions workflow. The Lambda and
its event source mappings are defined in
[infra/lib/graph-stack.ts](../../infra/lib/graph-stack.ts).

## What the graph looks like

Every event becomes one node labeled `:Event` plus a modality label (`:Note`,
`:Photo`, `:Location`, `:Stay`, and so on — the full table is in
[src/labels.ts](src/labels.ts)). Events that carry GPS coordinates also get
`:Geo`. Node properties are a strict allowlist — id, timestamps, text,
coordinates, media pointers — and device metadata never enters the graph, so
nothing privacy-sensitive can leak through friend-facing surfaces.

Two chains ("spines") run through each trip:

- **NEXT** — the temporal spine: every event linked to the next one in device
  time, across all types. Each edge carries `dtSec`, the seconds between the
  two events.
- **TRACK** — the spatial spine: only the `:Geo` events, linked in the same
  time order. Each edge carries `dtSec` and `meters` (great-circle distance),
  so walking the TRACK chain reconstructs the GPS route with distances.

Around the spines: the trip points at every event (`INCLUDES`) and at its
earliest one (`FIRST`); events bucket into `:Day` nodes in trip-local time;
and every non-GPS event anchors (`AT`) to the nearest GPS fix within 15
minutes, which is how a photo knows where it was taken.

```
(:Trip)──FIRST──▶ e1
   │  INCLUDES every event; COVERS every :Day

 NEXT spine (all events, device-time order):
   e1(note) ─▶ e2(gps) ─▶ e3(photo) ─▶ e4(gps) ─▶ e5(note)

 TRACK spine (gps fixes only, with meters):
   e2(gps) ────────────────▶ e4(gps)

 AT anchors:  e3(photo) ──AT──▶ e2(gps)     (nearest fix within 15 min)
 Days:        e1…e5 ──ON──▶ (:Day 2026-06-03) ◀──COVERS── (:Trip)
```

Bot replies additionally point back at the question they answer
(`REPLIES_TO`), and `stay` events (dwell periods derived by the Flink job)
get `INCLUDES` and `ON` edges only — they span the track rather than sitting
on it, so they stay off both spines.

## Fast path vs. splice

Live capture arrives in order, so the common case needs no graph reads at
all. The writer keeps each trip's chain pointers (last event, last GPS fix,
first event) in the DynamoDB ledger; when a new event lands at or past the
head of the chain, it merges the node and draws one NEXT edge (plus one TRACK
edge if the event has coordinates) from the remembered last event. That is
the fast path.

Out-of-order arrival — an import, a delayed upload from the phone's offline
outbox — takes the splice path instead
([src/writer.ts](src/writer.ts), `spliceChain`):

1. Query the graph for the event's temporal predecessor and successor within
   the trip, ordered by `t` (device `createdAt` as epoch milliseconds) with
   `seq` (the receipt ULID — a sortable unique id stamped at ingest) breaking
   ties.
2. If a predecessor-to-successor edge exists, delete it.
3. Wire predecessor to new event to successor, recomputing `dtSec` (and
   `meters` on TRACK).
4. Do the same for the TRACK spine among `:Geo` events, and hand the trip's
   `FIRST` edge to the new event if it is now the earliest.

In the default AuraDB mode everything runs in one graph transaction (Neptune
mode runs the same statements sequentially, atomic per statement), and the
Kafka partition key is the trip id, so each trip has exactly one writer at a
time — that is what makes the splice's read-then-write safe.

Device `createdAt` is authoritative for ordering because it records when the
event actually happened. Uploads can lag hours behind capture, and imports
arrive days later; ordering by server receipt time would drop a delayed batch
into the wrong place in the trip's story. Receipt order (`seq`) only breaks
exact-timestamp ties.

## Idempotency: the graphedAt short-circuit

Kafka delivers at-least-once, so every consumer must tolerate seeing the same
event twice. Before doing any graph work, the writer checks the event's
ledger row for a `graphedAt` timestamp and returns immediately if it is set;
after a successful write it stamps `graphedAt`
([src/ledger.ts](src/ledger.ts)). Each consumer owns its own marker field —
the produce pipeline owns `status`, the archiver owns `archivedAt`, this
writer owns `graphedAt` — so independent consumers never clobber each other.

The stamp is conditioned on the ledger row still existing
(`attribute_exists(pk)`, added July 2026). An unconditioned update would
re-create a deleted row as a partial "zombie" holding only the key and
`graphedAt` — the CI smoke test deletes its fixture row the moment
`graphedAt` appears, so a duplicate delivery landing after that delete used
to resurrect it. A late stamp of a deleted row is now dropped and logged;
any other ledger error still fails the batch so it retries. Replay is
unaffected: `--reset` re-creates missing rows before the writer stamps them,
and re-graphing a row-less event is a MERGE no-op
([test/ledger.test.ts](test/ledger.test.ts)). The deployed function still
runs the unconditioned stamp until the next backend deploy is dispatched.

Two crash windows around that marker are handled explicitly:

- A crash after the graph transaction but before `markGraphed` redelivers the
  record; a guard in the fast path detects "I am already the chain head" and
  skips the edge writes so no event ever gets a NEXT edge to itself.
- The bot job (next section) is produced *before* `graphedAt` is stamped. In
  the reverse order, a crash in between would let the duplicate short-circuit
  swallow the redelivery and lose the question forever.

## @bot mentions

When an inbound event's text starts with `@bot` (case-insensitive, and the
event is not itself a `bot_reply` — see `isBotEvent` in
[services/shared/src/envelope.ts](../shared/src/envelope.ts)), the writer
re-produces the original envelope onto the Kafka topic `wos.bot.jobs.v1`
after graphing it. The responder service consumes that topic and generates a
reply. If a crash redelivers the event, the job is produced again; the
responder's deterministic reply id makes the duplicate reply event a no-op.
This path is integration-tested; the responder has not yet been exercised in
production.

## Replay: rebuilding the graph

`just replay [--trip <id>] [--since <iso>] [--reset] [--dry-run]`
([tools/src/replay.ts](../../tools/src/replay.ts)) reads every archived
envelope back out of the S3 archive bucket, sorts by `seq` (the same order
the bus originally saw), and re-produces them to `wos.events.v1` in batches
of 100.

Two things to understand about it:

- **`--reset` is what makes the writer reprocess.** It removes `graphedAt`
  from each in-scope ledger row first; without it, the duplicate
  short-circuit skips every already-graphed event. "Rebuild the graph"
  therefore means re-running each event through the normal writer, whose
  MERGE statements (Cypher's create-if-absent write) converge on the same
  nodes and edges — not drop-and-recreate.
- **Replays hit every consumer.** The producer attaches a
  `wos-replay: true` Kafka header, but no consumer reads it — it is a
  breadcrumb for log forensics only. So a replay also re-runs the archiver
  (an idempotent overwrite of identical files) and the live-publisher
  (regenerates identical pages), and with `--reset` any `@bot` event
  re-produces its bot job. The responder deduplicates both the reply *event*
  (deterministic reply id) and the phone-facing inbox row (keyed on the
  reply's receipt `seq` since July 2026), so a replayed bot job converges on
  the same reply and the same inbox row instead of showing the reply twice
  in the app.

## Tests

Run `npm test` from this directory (or `npm test --workspaces` at the repo
root).

- Unit tests ([test/handler.test.ts](test/handler.test.ts),
  [test/labels.test.ts](test/labels.test.ts)) use in-memory fakes — no AWS,
  no Docker.
- Integration tests ([test/writer.int.test.ts](test/writer.int.test.ts),
  [test/splice.property.int.test.ts](test/splice.property.int.test.ts)) start
  a Neo4j 5 testcontainer — a throwaway Docker container the test suite
  manages — so Docker must be running; they self-skip when it is not
  ([test/harness.ts](test/harness.ts)). Set
  `WOS_GRAPH_URI`/`WOS_GRAPH_USER`/`WOS_GRAPH_PASSWORD` to run them against
  an external Neo4j instead (trip ids are prefixed `test-` and torn down).
- The duplicate-delivery test is first-class, per the repo-wide rule that
  every Kafka consumer proves idempotency before its handler logic: redelivery
  of a graphed event is a no-op, redelivery after a simulated crash never
  self-loops the spine, and the bot job is produced before the marker.
- A property test feeds the same trip in five insertion orders
  (chronological, reversed, three seeded shuffles) and asserts all converge
  to identical NEXT, TRACK, and AT structure.
- Coverage gates are CI-blocking: 80 percent lines, and 100 percent branch
  coverage on [src/labels.ts](src/labels.ts)
  ([vitest.config.ts](vitest.config.ts)).

## Configuration

Secrets arrive as ARNs (Amazon Resource Names) and are resolved into plain
values at Lambda cold start by `resolveSecretEnv`
([services/shared/src/secrets.ts](../shared/src/secrets.ts)). Inline values
always win over ARNs, which is how tests and local runs inject configuration
directly.

| Variable | Purpose |
| --- | --- |
| `WOS_LEDGER_TABLE` | DynamoDB table for `graphedAt` markers and trip state. |
| `WOS_GRAPH_MODE` | `aura` (default) or `neptune`. |
| `WOS_GRAPH_SECRET_ARN` | Aura mode: Secrets Manager secret `{uri, username, password}`, resolved to `WOS_GRAPH_URI` / `WOS_GRAPH_USER` / `WOS_GRAPH_PASSWORD` at cold start. |
| `WOS_NEPTUNE_ENDPOINT` | Neptune mode: cluster HTTPS endpoint; auth is IAM-signed, and the Lambda runs inside a VPC. |
| `WOS_KAFKA_BROKERS` | Comma-separated Kafka bootstrap servers. |
| `WOS_KAFKA_SECRET_ARN` | Confluent API key/secret, resolved to `WOS_KAFKA_API_KEY` / `WOS_KAFKA_API_SECRET` at cold start. |

## Where to look next

- [src/writer.ts](src/writer.ts) — the core algorithm: fast path, splice,
  Day chain, AT anchoring, bot-job ordering.
- [src/labels.ts](src/labels.ts) — the label table and the node-property
  allowlist.
- [services/shared](../shared) — the event envelope schema, graph client,
  and Kafka helpers this service builds on.
- [docs/queries.md](../../docs/queries.md) — canonical Cypher queries over
  the two spines, kept inside the dialect subset that runs on both AuraDB
  and Neptune.
- [docs/PRD.md](../../docs/PRD.md) §6 — the graph model specification.
