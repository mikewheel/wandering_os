# Graph-writer

A Lambda function that turns the event stream into a graph of trips, days and events. The MCP server, the publishers and the `@bot` responder all read that graph. It can be rebuilt at any time from the S3 archive.

![The graph stack: two topics in, AuraDB, ledger, bot jobs and stored records out](../../docs/diagrams/stack-graph.svg)

## Entry point

`handler` in [src/handler.ts](src/handler.ts) decodes a Kafka batch and calls `writeEnvelope` in [src/writer.ts](src/writer.ts) for each record.

| | |
|---|---|
| Trigger | `wos.events.v1`, group `wos-graph-writer` |
| Trigger | `wos.derived.v1`, group `wos-graph-writer-derived`: `stay` events from Flink. `live_stats.v1` records on this topic are forwarded without a write |
| Reads and writes | Graph database, through [shared/src/graph.ts](../shared/src/graph.ts) |
| Reads and writes | Ledger table: `graphedAt` per event, chain pointers and label counts per trip ([src/ledger.ts](src/ledger.ts)), edits and deletes per target |
| Produces | `wos.bot.jobs.v1`, the original envelope of each `@bot` event |
| Produces | `wos.graphed.v1`, every record of the batch once handled, unchanged |
| On failure | Batch metadata to the SQS queue `wos-events-dlt` |

## Graph model

```
(:Trip) ──FIRST──▶ e1
   │ INCLUDES every event, COVERS every :Day

NEXT   e1(note) ─▶ e2(gps) ─▶ e3(photo) ─▶ e4(gps)     every event, in capture order
TRACK              e2(gps) ───────────────▶ e4(gps)     located events only
AT                 e2(gps) ◀─── e3(photo)               nearest fix within 15 minutes
ON     e1…e4 ─▶ (:Day 2026-06-03)                       trip-local date
```

| Edge | Meaning | Properties |
|---|---|---|
| `NEXT` | Next event in capture order. `:Day` nodes form their own `NEXT` chain | `dtSec` |
| `TRACK` | Next located event | `dtSec`, `meters` |
| `AT` | From an event without coordinates to its nearest located event | `dtSec` |
| `REPLIES_TO` | From a bot reply to the question | |

Labels come from [src/labels.ts](src/labels.ts). Every event is an `:Event` with one modality label (`:Note`, `:Photo`, `:Location` and so on), plus:

- `:Geo` when it has its own coordinates
- `:Imported` for imported or backdated events
- `:Derived` for stays and other generated events
- `:Synthetic` for post-deploy smoke tests, which public queries exclude

Node properties come from the allowlist in `nodePropsFor`. Device metadata is absent from it, so it never enters the graph. Voice notes and videos keep the app's transcript of their sound as `transcript`, beside the caption in `text`.

Stays get `INCLUDES` and `ON` edges only. Events without a trip become standalone nodes. Example queries are in [docs/queries.md](../../docs/queries.md).

## Ordering and the splice

Events are ordered by `t`, the device's `createdAt` in epoch milliseconds. Ties break on `seq`, the receipt id.

**Fast path.** The ledger remembers each trip's last event, last located event and first event. When a new event is at or after the last one, the writer adds one `NEXT` edge, and one `TRACK` edge if it has coordinates.

**Splice.** Late uploads and imports land earlier in the trip. `spliceChain` then:

1. finds the event's predecessor and successor in the graph
2. deletes the edge between them, if there is one
3. links predecessor → new event → successor and recomputes `dtSec` and `meters`

It does this for `NEXT`, then for `TRACK` among located events. `FIRST` moves when the new event is the earliest.

## Edits and deletes

`applyRevision` in [src/revise.ts](src/revise.ts) handles `event_edit` and `event_delete`. Neither becomes a node.

| Event | Effect |
|---|---|
| Edit | Sets `text` on the target's node. For a `trip_start` or `trip_summary`, also the name or summary of the trip |
| Delete | Removes the node, links its neighbours in `NEXT` and `TRACK`, moves `AT` anchors to the next nearest fix, removes a day left empty, and recomputes the trip's pointers and summary |

When a target arrives after its edit or delete, `writeEnvelope` finds the stored change in the ledger: the event is written with its new text, or not at all. The result is the same in any order of arrival. [services/shared](../shared/README.md#edits-and-deletes) lists which types can change.

## One writer per trip

The trip id is the Kafka message key, so one trip has one writer at a time. That makes the read-then-write in the splice safe. The exception is a batch that times out: its last transaction can overlap the retry. On AuraDB the whole write is one transaction; Neptune commits each statement separately.

## Forwarding to the live-publisher

After a batch, the handler produces every record it handled to `wos.graphed.v1` with its key, value and headers unchanged, plus a `wos-source-topic` header. Duplicates and `live_stats.v1` records are included. The live-publisher reads only that topic, so it never renders a page from a graph that lacks the event, and a trip's `trip_end` reaches it after the trip's earlier events.

| Failure | Handling |
|---|---|
| A record fails | The records before it are forwarded, then the error is rethrown and the ESM retries the batch |
| The forward fails | The handler throws and the ESM retries. Records already in the graph come back as `duplicate` and are forwarded again |

## Idempotency

`writeEnvelope` returns `duplicate` when the event's ledger row already has `graphedAt`, and sets it after a successful write. Three crash cases have their own handling:

| Crash point | Handling |
|---|---|
| After the graph commit, before `graphedAt` | On redelivery the event is already the head of the chain, so the fast path skips the edge writes and avoids a self-loop |
| Around the bot job | The job is produced before `graphedAt` is set, so a redelivery repeats the job. The responder deduplicates it |
| During an edit or delete | Every step can be repeated, and the pointers are computed from the graph |

On AuraDB, [src/schema.ts](src/schema.ts) creates a uniqueness rule for events, trips and days when the Lambda starts. Overlapping runs then can't store a node twice, and lookups by id use an index. If the log says `uniqueness rule not created`, the graph already holds duplicates: clear it and replay.

Setting `graphedAt` requires the row to exist. If the row has been deleted, the stamp is dropped and logged.

## Replay: rebuilding the graph

```bash
just replay --dry-run
just replay --trip <id> --reset
```

[tools/src/replay.ts](../../tools/src/replay.ts) reads envelopes from the archive, sorts them by `seq` and produces them to `wos.events.v1` again.

- `--reset` removes `graphedAt` from the events in scope, and the chain pointers and counts of their trips. Without it the writer skips events it has already graphed.
- The result is the same whether the database is empty or still holds the trip.
- Every consumer sees the replayed events. The archiver and live-publisher rewrite identical files. With `--reset`, `@bot` events queue their jobs again and the responder converges on the same reply.
- Stays come from Flink and are absent from the archive. Run the Flink job during the replay to regenerate them.

## Configuration

Set in [infra/lib/graph-stack.ts](../../infra/lib/graph-stack.ts).

| Variable | Meaning |
|---|---|
| `WOS_LEDGER_TABLE` | Ledger table |
| `WOS_GRAPH_MODE` | `aura` (default) or `neptune` |
| `WOS_GRAPH_SECRET_ARN` | Secret with `uri`, `username` and `password` for AuraDB |
| `WOS_NEPTUNE_ENDPOINT` | Cluster endpoint, in `neptune` mode |
| `WOS_KAFKA_BROKERS` | Comma-separated bootstrap servers |
| `WOS_KAFKA_SECRET_ARN` | Secret with the Confluent API key |

For local runs, set `WOS_GRAPH_URI`, `WOS_GRAPH_USER`, `WOS_GRAPH_PASSWORD`, `WOS_KAFKA_API_KEY` and `WOS_KAFKA_API_SECRET` directly. They take precedence over the secret ARNs.

## Tests

```bash
npm test --workspace services/graph-writer
```

- [test/writer.int.test.ts](test/writer.int.test.ts), [test/splice.property.int.test.ts](test/splice.property.int.test.ts) and [test/revisions.int.test.ts](test/revisions.int.test.ts) need Docker for a Neo4j 5 container, or `WOS_GRAPH_URI`.
- [test/schema.int.test.ts](test/schema.int.test.ts) writes the same events from six overlapping runs. It needs Docker too.
- The property test inserts the same trip in order, reversed and in three shuffles, and checks that the `NEXT`, `TRACK` and `AT` edges match each time. Run it after any change to the splice.
- The revisions test compares a trip with edits and deletes to one that never needed them, in several orders of arrival, and checks that a replay gives the same trip.
- [src/labels.ts](src/labels.ts) must keep 100% branch coverage.
