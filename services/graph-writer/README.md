# Graph-writer

A Lambda function that turns the event stream into a graph of trips, days and events. The MCP server, the publishers and the `@bot` responder all read that graph. It can be rebuilt at any time from the S3 archive.

![The graph stack: two topics in, AuraDB, ledger, bot jobs and stored records out](../../docs/diagrams/stack-graph.svg)

## Entry point

`handler` in [src/handler.ts](src/handler.ts) decodes a Kafka batch, forwards its `trip_delete` records to the live-publisher, and calls `writeEnvelope` in [src/writer.ts](src/writer.ts) for each record. Consecutive location fixes go to `writeFixes` in [src/runs.ts](src/runs.ts), which can [store them together](#runs-of-location-fixes).

| | |
|---|---|
| Trigger | `wos.events.v1`, group `wos-graph-writer` |
| Trigger | `wos.derived.v1`, group `wos-graph-writer-derived`: `stay` events from Flink. `live_stats.v1` records on this topic are forwarded without a write |
| Reads and writes | Graph database, through [shared/src/graph.ts](../shared/src/graph.ts) |
| Reads and writes | Ledger table: `graphedAt` per event; per trip its window, its hold from `trip_start` (`publishWhileLive: false`), the tombstone of a deleted trip, chain pointers and label counts ([src/ledger.ts](src/ledger.ts)); edits and deletes per target, with the capture time of a deleted event where the API could not store it (`fixT`); reads the capture time and `located` flag of an event's `EV#` row, and fills in `located` on a row from before the API recorded it |
| Produces | `wos.bot.jobs.v1`, the original envelope of each `@bot` event |
| Produces | `wos.graphed.v1`, every record of the batch once handled, unchanged. A `trip_delete` goes before the batch is written, and an edit or delete also when that write fails |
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
| `REPLIES_TO` | From a bot reply to the question, tripped or untripped, when the question is in the graph as the reply is written | |

Labels come from [src/labels.ts](src/labels.ts). Every event is an `:Event` with one modality label (`:Note`, `:Photo`, `:Location` and so on), plus:

- `:Geo` when it has its own coordinates
- `:Imported` for imported or backdated events
- `:Derived` for stays and other generated events
- `:Synthetic` for post-deploy smoke tests, which public queries exclude

Node properties come from the allowlist in `nodePropsFor`. Device metadata is absent from it, so it never enters the graph. Voice notes and videos keep the app's transcript of their sound as `transcript`, beside the caption in `text`. A bot reply keeps its question's `eventId`, lowercased, as `replyTo`. Each node keeps the event's own `tzOffsetMin`, which files an event moved to a new time under its local day; a new place alone leaves the event on its day. A node written before nodes kept their offset takes the trip's offset when its time changes, until a replay writes it again.

Stays get `INCLUDES` and `ON` edges only. A stay node carries `t` at its start and `endT`, the epoch milliseconds of its exact end; stays written before `endT` existed end at `t` plus `durationMin`, which is rounded to the minute. Events without a trip become standalone nodes. Example queries are in [docs/queries.md](../../docs/queries.md).

## Ordering and the splice

Events are ordered by `t`, the device's `createdAt` in epoch milliseconds, or the time an edit gave the event. Ties break on `seq`, the receipt id.

**Fast path.** The ledger remembers each trip's last event, last located event and first event. When a new event is at or after the last one, the writer adds one `NEXT` edge, and one `TRACK` edge if it has coordinates. It also deletes an edge that leads from the last event past the new one. Only a kept graph has such an edge, when an event arrived after a replay that ended part way. An event with coordinates that is before the last located one is spliced in: that one can be later than the last event when a replay cleared the pointers while a late event was being stored.

**Splice.** Late uploads and imports land earlier in the trip. [src/chains.ts](src/chains.ts) then:

1. finds the event's predecessor and successor in the graph
2. deletes the edges the event has if the graph already holds it: on a replay into a kept graph, one of them can pass over an event that arrived since
3. deletes the edges out of the predecessor and into the successor: in an intact chain, the edge between them, and on a replay into a kept graph, also an edge the fast path drew between the two ends of a gap from the reset pointers
4. links predecessor → new event → successor and recomputes `dtSec` and `meters`

It does this for `NEXT`, then for `TRACK` among located events. Late location fixes that belong between the same two events can go in [as one stretch](#runs-of-location-fixes). [src/anchors.ts](src/anchors.ts) then anchors an event without coordinates to its nearest fix, or lets a new fix take over the anchors of nearby events it is nearer to. A moved event is linked again with the same steps. When an event is moved or deleted, the ones on either side of it by time are linked to each other.

The trip's last event, sent again, is spliced as well, because its links can be missing. On a replay into a kept graph, a move or a delete takes the ledger's pointers from the graph, and they can name a last event that the replay has yet to send. Events that arrived since the replay began are not linked to it yet.

**First event.** `FIRST` moves to an event that is earlier than the ledger's first one, and to the next event of a trip whose pointers `just replay --reset` has cleared. The edge a kept graph still has to an earlier event goes then, and comes back when that event is sent again.

**Days.** Every write files its event under its local day and puts that day between the trip's last day before it and first day after it. Nothing changes when the day is already there, so the writer does not have to know whether it is new.

## Round trips to the graph

The database can be on another continent, about 90 ms away, and a write takes as long as the answers it waits for. The statements of a transaction leave without waiting for each other ([services/shared](../shared/README.md#statements-of-a-transaction)); a splice alone needs an answer, its neighbours, before it can write.

| Written | Round trips, with BEGIN and COMMIT |
|---|---|
| An event at the end of its trip, a stay, or an event without a trip | 3 |
| A late event, or the last one sent again | 4 |
| A run of location fixes at the end of the trip, up to a whole batch | 3 |
| A run of late location fixes, up to a whole batch | 4 |

An edit, a move or a delete waits for what it reads step by step and takes more.

### Runs of location fixes

On a drive the app sends fixes faster than the graph can commit them one by one. After a stretch without signal it sends hundreds at once, and all of them are late when a note with a later time was added on the website meanwhile. `writeFixes` stores consecutive fixes in one transaction, a run. Every fix in a run:

- is a `location` or `location_stream` event with coordinates that asks the bot nothing
- belongs to the same trip, which is not deleted, and follows the fix before it in the batch with no other record in between
- has no `graphedAt`, occurs once, and has no edit or delete in the ledger

By `(t, seq)`, a run has one of two places in its trip:

| Place | Fixes | Links |
|---|---|---|
| The end of the trip | Each lies at or after the one before it; the first, at or after the trip's last event | From each fix to the next, starting at the ledger's pointers |
| One gap | None lies after the trip's last event, and all lie between the same two stored events or before the first one, in any order | Predecessor → fixes in the order of `(t, seq)` → successor, with the neighbours of the first fix, which all of them share |

The ends of a gap are read inside the transaction. The run stops before the first fix that lies outside them, and the next run starts with that fix. A backlog on both sides of a stored note therefore takes two runs, and a late fix that turns out to be alone in its gap is a run of one.

`writeEnvelope` handles every record outside a run in its turn, and the order of the batch is kept. Such a record can be a fix: one that has an edit or a delete, one with no fix behind it that could join, and those of a deleted trip.

The transaction holds the statements `writeEnvelope` issues for each fix, in the order of arrival, with those for the `:Trip` node, the place of a day and the ends of a gap issued once. After the commit the ledger gets the trip's pointers in one update, then `count_Location` rises by the size of the run, then every fix gets its `graphedAt`. The graph and the ledger end as if the fixes had been written one at a time.

Only the first fix of a late run can be in the graph already, as after a crash before its `graphedAt` or on a replay into a kept graph: the gap is the one around it. It can be the trip's last event. Any other fix that the graph holds is an end of the gap, and the run stops before it. A replay into a kept graph therefore writes its late fixes one at a time, except one that new fixes of its gap follow.

## Edits and deletes

`applyRevision` in [src/revise.ts](src/revise.ts) handles `event_edit` and `event_delete`. Neither becomes a node.

| Event | Effect |
|---|---|
| Edit of the text | Sets `text` on the target's node. For a `trip_start` or `trip_summary`, also the name or summary of the trip |
| Edit of the time or place (`moveTarget`) | In one transaction: unlinks the node from `NEXT`, `TRACK`, `FIRST`, its day and its `AT` anchors, sets `createdAt`, `t` and the coordinates (a new place adds `:Geo` and drops `alt` and `hAcc`; `place: null` removes `:Geo`, except from a `location` event, which keeps its place), and links it again with the splice. Then recomputes the trip's pointers. Events that borrowed their place from the node are anchored again |
| Delete | Removes the node, links its neighbours in `NEXT` and `TRACK`, moves `AT` anchors to the next nearest fix, removes a day left empty, and recomputes the trip's pointers, `FIRST` edge and summary. A target with coordinates also removes the stays around it, and a question to `@bot` also removes its replies |

When a target arrives after its edit or delete, `writeEnvelope` finds the stored change in the ledger: the event is written with its new text, time and place, or not at all. A node already in the graph when its event arrives again, as on a replay into a kept graph, is moved first. The result is the same in any order of arrival. [services/shared](../shared/README.md#edits-and-deletes) lists which types can change.

### Replies to a deleted question

A `bot_reply` counts as deleted once the question it answers has a delete ([services/shared](../shared/README.md#edits-and-deletes)).

| Arrives | What the writer does |
|---|---|
| The delete of a question | Finds the replies by the `replyTo` on their nodes, by their `REPLIES_TO` edges, and by the id the responder derives from the question's (`botReplyIdFor` in [shared/src/ids.ts](../shared/src/ids.ts)). Older versions stored replies without `replyTo`, so the id finds the ones without an edge: an untripped reply, and a reply whose question an older version deleted, which a new `event_delete` of the question removes. Removes each one as a delete of its own, before the question, and logs `replies removed` with the `tripId`, the question's `eventId` and the `replyIds`. A crash in between leaves the question and the remaining replies to the redelivery |
| A reply whose question already has a delete | Not written and not counted; returns `ignored`. A node of the reply that an earlier delivery or version stored is removed as a delete removes it |
| A reply, while its question is deleted | After its write commits, the reply reads its question's revision again. On a delete it removes itself and returns `ignored` |

The second read finds a delete recorded while the reply was written:

- An untripped reply and the delete of its question can be handled at the same moment. Without a trip the Kafka key falls back to the device and then to the event id (`messageKeyFor` in [shared/src/kafka.ts](../shared/src/kafka.ts)), and a reply carries no device, so the two ride different partitions.
- A tripped reply shares its trip's partition with the delete, which waits behind it, but the API records the delete in the revision store before it sends it.

A reply whose question is not in the graph when it is written, as when a replay handles the reply's partition first, gets no edge and names its question in `replyTo`.

### Stays behind a deleted fix

A stay is removed when the capture time of a deleted event that was captured with coordinates lies between the stay's start and its exact end ([shared/src/stays.ts](../shared/src/stays.ts)). That capture time is `fixT` on the event's `REV#` row, null for an event captured without coordinates ([services/shared](../shared/README.md#stays-and-deleted-location-points)). The API stores it with the delete, so the rule holds in any order of arrival and after a replay. A move leaves the stays as they are.

| Arrives | What the writer does |
|---|---|
| A delete | Removes the node, if the graph has it, and in the same transaction the trip's stays around `fixT` |
| A delete whose row lacks `fixT` | Records it first, when the graph has the node: the time and `located` come from the event's `EV#` row, and the node's `t` and coordinates stand in for a row without them. A row from before the API recorded `located` gets it from the event or its node before an edit first changes the event's place |
| A deleted event, after its delete | Records `fixT` from its own `createdAt` and coordinates where the row lacks it, and removes the stays around it. The event itself is not written |
| A stay | Reads the trip's revisions before the write. A stay around a `fixT` is not written, is not counted and returns `ignored`; a node that an earlier delivery stored is removed. After the write commits, the writer reads the revisions again and removes the stay if a `fixT` appeared meanwhile |

The delete arrives on `wos.events.v1` and the stay on `wos.derived.v1`, through two triggers that can run at once. Each side's fact is stored before it looks for the other's: `fixT` is in the ledger before the delete queries stays, and the stay commits and is counted before its second read. One of them sees both.

Each removed stay lowers `count_Stay` by one. The count is approximate: stays have no `EV#` row, so every redelivery of a stored stay counts again, and `just replay --reset` clears the count of a stay it does not send again.

Every removal is logged as `stays removed` with `stayIds`, the `tripId`, the `eventId` whose handling removed the stays and, when known, the `fixT` that matched. That event is the deleted one, or the stay itself when an earlier delivery stored it and it then finds a `fixT` inside its window. A stay dropped before it was written logs only `processed` with `outcome: ignored`.

Untripped stays follow the same rule among the standalone `:Stay` nodes, with the times under `REV#UNTRIPPED`.

### Edits and deletes while the graph is unreachable

The API has an edit or delete in the ledger before it answers, and every publish lays the ledger's changes over the trip it loads ([publisher](../publisher/README.md#how-a-publish-works)). A page can therefore follow a change that the graph lacks, and the handler tells the live-publisher about it although it could not write the batch:

| While the graph is unreachable | Result |
|---|---|
| Each delivery of the batch | Fails on its first graph write. The driver repeats a write for 30 to 70 seconds, and a new Lambda container spends as long on a [uniqueness rule](#idempotency) before it. The handler then forwards the batch's `event_edit` and `event_delete` records, logs `revision forwarded` for each, and the batch is retried |
| Each repeated forward | The live-publisher rebuilds the page from the archive and the ledger, which gives the same page, and CloudFront answers its invalidation for a deleted event with the one it made for the same reference ([live-publisher](../live-publisher/README.md#duplicates-and-cost)) |
| The graph answers before the retries end | The batch is written and forwarded as a whole, the edits and deletes once more. That rebuild has what the writer recorded on the way, such as the capture time of a deleted event that the API could not store |
| The retries end | The batch goes to the dead-letter queue. The pages keep the changes, because every later publish reads the ledger too, and MCP withholds what was deleted. A replay that covers the batch ([GETTING_STARTED.md](../../docs/GETTING_STARTED.md) §18.5) brings the changes into the graph, where MCP finds the edits |

Lambda delivers one batch of a partition at a time, so a change behind other batches of its partition waits until those are written or given up. Giving up on one takes eleven deliveries, about ten minutes in all, and a trip that is being recorded fills a batch with every 25 fixes.

## Deleted trips

A `trip_delete` removes its whole trip ([services/shared](../shared/README.md#deleted-trips)). `writeEnvelope`:

1. records the tombstone on `TRIP#<tripId>/STATE`: `deletedAt`, kept from the first time, and `visibility: hidden`
2. removes the trip's events, stays and days in transactions of at most 1,000 nodes (`TRIP_REMOVAL_BATCH` in [src/revise.ts](src/revise.ts)), then the `:Trip` node together with anything attached to it since the last batch
3. removes the chain pointers and the summary from the trip's ledger row, and logs `trip removed` with `tripId`, `eventId` and the number of `nodes`
4. sets `graphedAt` on the `trip_delete`

The `:Trip` node goes last. A crash part way then leaves each remaining event attached to its trip, where the trip's tombstone hides it, and the redelivery removes the rest. An event without its trip would read as an untripped capture to the publishers and MCP.

The handler forwards the `trip_delete` to the live-publisher before these steps, before it writes any record of the batch, and stores the trip's tombstone first. The live-publisher's takedown reads only the ledger, so the page comes down while the graph is unreachable:

| While the graph is unreachable | Result |
|---|---|
| Each delivery of the batch | Stores the tombstone, forwards the `trip_delete` and logs `trip_delete forwarded`, then fails on the first graph write and is retried |
| Each repeated forward | The live-publisher's takedown finds nothing left, and CloudFront answers its invalidation with the one it made for the same reference ([live-publisher](../live-publisher/README.md#duplicates-and-cost)) |
| The retries end | The batch goes to the dead-letter queue. The trip stays in the graph, where its tombstone withholds it from MCP and the publishers, until a replay that covers the `trip_delete` ([GETTING_STARTED.md](../../docs/GETTING_STARTED.md) §18.5) removes it |

Every event of a deleted trip handled afterwards, edits, deletes and stays included, is marked graphed and returns `ignored`. Before it writes an event or a [run of location fixes](#runs-of-location-fixes), the writer reads the trip's ledger row, strongly consistent, and checks `deletedAt`. One read covers a run: a `trip_delete` shares the partition of its trip's events, so it is handled before the whole run or after it. A stay arrives through the other trigger and can be stored while the trip is removed, which brings the `:Trip` node back. After its write commits, the stay reads the row again; on a tombstone it removes itself and the trip and returns `ignored`. A stay that finds the tombstone on its first read runs the same removal, since an earlier delivery of it may have been stored and stopped before the removal finished.

The trip's `EV#` and `REV#` rows and its counts stay in the ledger, and its events stay in the archive.

## One writer per trip

The trip id is the Kafka message key, so one trip has one writer at a time. That makes the read-then-write in the splice safe. The exception is a batch that times out: its last transaction can overlap the retry. On AuraDB the whole write is one transaction; Neptune commits each statement separately.

## Forwarding to the live-publisher

After a batch, the handler produces every record it handled to `wos.graphed.v1` with its key, value and headers unchanged, plus a `wos-source-topic` header. Duplicates and `live_stats.v1` records are included. The live-publisher reads only that topic, so an event is in the graph before its page is rendered, and a trip's `trip_end` reaches it after the trip's earlier events.

Two kinds of record can go sooner, because the publishers read what they change from the ledger:

| Record | Forwarded |
|---|---|
| `trip_delete` | Before the batch is written, once its tombstone is stored. The forward after the batch leaves it out. The takedown it triggers reads only the ledger ([Deleted trips](#deleted-trips)) |
| `event_edit`, `event_delete` | After the batch, like other records, because the writer can record on the way what takes a stay off the page. When the write of the batch fails, also right after the failure ([Edits and deletes while the graph is unreachable](#edits-and-deletes-while-the-graph-is-unreachable)) |

| Failure | Handling |
|---|---|
| A record fails | The records before it are forwarded, and behind them every edit and delete that was not written, the failed record included. Then the error is rethrown and the ESM retries the batch. A run fails as a whole, so none of its fixes is forwarded. When this forward fails too, its error is logged and the retry repeats it |
| The forward fails | The handler throws and the ESM retries. Records already in the graph come back as `duplicate` and are forwarded again |
| The tombstone or the forward of a `trip_delete` fails | The handler throws before it writes anything, and the ESM retries the batch |

## Logs and the request id

The handler logs a `batch` line with every event id before it writes, `trip_delete forwarded` for each `trip_delete` it forwards ahead of the batch, a `processed` line per event with its `outcome` and `tookMs`, and `record failed` with the record's offset before it rethrows, followed by `revision forwarded` for each edit or delete it forwards without having written it. The lines of a run of several fixes carry its size as `runSize` and the time of the whole run as `tookMs`. A run that fails is named by its first record. A delete that takes bot replies along logs `replies removed`, and one that takes stays along logs `stays removed`. A bot job carries the `wos-request-id` header of the `@bot` event's record, so the responder's lines name the same produce request. [OBSERVABILITY.md](../../docs/OBSERVABILITY.md#following-one-event) lists the fields.

## Idempotency

`writeEnvelope` returns `duplicate` when the event's ledger row already has `graphedAt`, and sets it after a successful write. These crash cases have their own handling:

| Crash point | Handling |
|---|---|
| After the graph commit, before `graphedAt` | The redelivery writes the event again, with the same result. Once the pointers name it as the last event, it is spliced into the place it already has, so it is never linked to itself |
| After a run commits, before every fix has its `graphedAt` | The pointers are written before any mark, so no fix counts as graphed that the chain does not know. The redelivery writes the fixes without a mark again, alone or in other runs. Those that the pointers have reached are spliced into the places they already have |
| After the count, before `graphedAt` | The redelivery counts the event, or each fix of the run, again |
| Between two statements on Neptune, which commits each on its own | Every statement can be repeated, and the redelivery issues them all again, those that place a new day included |
| Around the bot job | The job is produced before `graphedAt` is set, so a redelivery repeats the job. The responder deduplicates it |
| During an edit, move or delete | Every step can be repeated, and the pointers are computed from the graph. A question's replies are removed before the question. A move unlinks and links the node on every run, so a redelivery ends in the same graph, also after a move that stopped between two statements on Neptune. The events anchored to a moved fix keep that anchor until each has taken the nearest other fix |
| After a stay is stored, before its second read of the revisions | On redelivery the stay finds the `fixT` before the write and removes its own node |
| After a reply is stored, before its second read of its question's revision | On redelivery the reply finds the question's delete before the write and removes its own node |
| After a `trip_delete` is forwarded, before the trip is removed | The redelivery forwards it again, and the live-publisher's takedown finds nothing left |
| After the edits and deletes of a failed batch are forwarded | Every redelivery forwards them again, alone while the write fails and with their batch once it is written. The live-publisher rebuilds the same page |
| A `trip_delete` already graphed, delivered again | Forwarded like any duplicate, without writing its tombstone again, so a trip the owner restored by hand ([UNPUBLISH_PLAN.md](../../docs/UNPUBLISH_PLAN.md#deleting-and-erasing-a-trip)) stays restored |
| Part way through removing a deleted trip | The tombstone is already recorded, so the trip's events are ignored meanwhile. The redelivery removes what is left |
| After a stay of a deleted trip is stored, before its removal finishes | On redelivery the stay finds the tombstone on its first read and removes itself and the `:Trip` node it brought back |

On AuraDB, [src/schema.ts](src/schema.ts) creates a uniqueness rule for events, trips and days before the first write of each Lambda container, after the batch's `trip_delete` records are forwarded. Overlapping runs then can't store a node twice, and lookups by id use an index. The log line `uniqueness rule not created` carries the label and the error:

| Error | Meaning |
|---|---|
| A constraint violation | The graph already holds duplicates: clear it and replay |
| An error that says the driver could not reach the server | The graph could not be reached, as while AuraDB is paused. The other rules are not tried, because an attempt lasts half a minute or more. Rules created earlier stay in place, and the next Lambda container tries again |

Setting `graphedAt` requires the row to exist. If the row has been deleted, the stamp is dropped and logged.

## Replay: rebuilding the graph

```bash
just replay --dry-run
just replay --trip <id> --reset
```

[tools/src/replay.ts](../../tools/src/replay.ts) reads envelopes from the archive, sorts them by `seq` and produces them to `wos.events.v1` again.

- `--reset` removes the chain pointers and counts of the trip in `--trip`, or of every trip in the ledger, then reads the archive, then removes `graphedAt` from the events it sends. With `--since`, the pointers and counts stay. Without `--reset` the writer skips events it has already graphed. The reading takes minutes: an event that arrives meanwhile sets the pointers again, so the event after it is linked to it, even when the replay does not send it.
- The writer stores a trip's hold (PRD §9.3) from the replayed `trip_start` and its `endedAt` from the replayed `trip_end`, so a replay rebuilds both. A release of the hold (`holdReleasedAt`) exists only in the ledger, like `visibility`, and `--reset` keeps all three.
- The result is the same whether the database is empty or still holds the trip. With the trip still there, its late fixes are written one at a time, so a long backlog takes longer.
- During a live trip a replay is slow. Once an event has arrived after the clearing, everything the replay sends of its trip counts as late and is written alone, about 0.4 s per event on AuraDB: half an hour for 5,000 fixes instead of two minutes. The trip's new events wait behind them.
- An event that arrives while a replay runs, or after one that ended part way, can leave a wrong or a missing edge in `NEXT` or `TRACK`, and the trip's distance is then off by a stretch of the route. Another replay with `--reset` repairs it.
- The counts (`count_…`) are approximate after a replay during a trip: an event that arrives after the clearing and is sent again counts twice. Nothing reads them.
- Every consumer sees the replayed events. The archiver and live-publisher rewrite identical files. With `--reset`, `@bot` events queue their jobs again and the responder converges on the same reply.
- Edits come back with their events: the replay records the archived edits and deletes in the ledger first, so each event is written at its edited time and place.
- Stays come from Flink and are absent from the archive. Run the Flink job during the replay to regenerate them.
- A deleted trip stays absent. Its events are ignored while the tombstone is in the ledger, and its `trip_delete` removes whatever a graph restored from before the delete still holds.
- A reply to a deleted question does not come back, and a replay with `--reset` removes one that a version without this rule left in the graph.
- A stay behind a deleted fix does not come back. Flink emits it again, because it skips deletes, and the writer drops it. When the ledger was lost, the replay records the archived deletes first, and each deleted event records its `fixT` again when it is sent. A replay with `--reset` also removes a stay that a version without this rule left in the graph. Without `--reset` the deleted fix is a duplicate and its stay remains.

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

- The `*.int.test.ts` files need Docker for a Neo4j 5 container, or `WOS_GRAPH_URI`.
- [test/schema.int.test.ts](test/schema.int.test.ts) writes the same events from six overlapping runs of the writer.
- [test/splice.property.int.test.ts](test/splice.property.int.test.ts) inserts the same trip in order, reversed and in three shuffles, and checks that the `NEXT`, `TRACK` and `AT` edges match each time. It also delivers random new times as edits, shuffled with the events or after all of them, and compares the chains with those of the trip captured at the final times. Each case is also delivered through the handler in batches of several sizes, and every delivery is replayed into the kept graph and checked again. A further case sends a late event again after a new one has taken the place next to it. Run it after any change to the splice.
- [test/runs.int.test.ts](test/runs.int.test.ts) delivers a trip in batches of several sizes and compares its whole graph and its ledger with those of one event per batch: in eight orders of arrival over four days, with late backlogs in one gap and in several, with duplicates, with edits, deletes and stays around the fixes, with a `trip_delete` in the batch, and with crashes at every ledger write, of a run at the end of the trip and of a late one, followed by a redelivery with other batch boundaries. It also stores a run whose transaction the server asks to repeat, and new fixes that arrive during a replay into a kept graph, also when an edit or a delete has set the pointers from that graph, or after one that ended early and is run again, and checks that fixes without an offset, as the v0.1.0 app sends them, are filed under the trip's local day, in a run and one at a time.
- [test/runs.test.ts](test/runs.test.ts) checks which fixes form a run, what a run writes to the ledger, its log lines, and what is forwarded when a record fails.
- [test/chains.test.ts](test/chains.test.ts) checks that an event taken out of the chains keeps no edge, and which events are linked in its place.
- [test/round-trips.test.ts](test/round-trips.test.ts) counts the round trips of each kind of new event and of batches of location fixes, in order and late, with a stand-in graph that answers everything issued so far at once. It also checks that no statement that stores an event matches two unconnected nodes in one clause, which would lengthen its answer. Edits, moves and deletes are not counted.
- [test/cut-short.int.test.ts](test/cut-short.int.test.ts) commits every statement on its own, as Neptune does, stops a write after each of them, delivers the batch again and compares the whole graph.
- [test/revisions.int.test.ts](test/revisions.int.test.ts) compares a trip with edits, moves and deletes to one that never needed them, in several orders of arrival, and checks that a replay gives the same trip, also into a kept graph with two late or moved events in one gap, or with a delete or a move that arrives while the replay runs. A move is also delivered twice, interrupted before the ledger write, cut short after each of its statements with every statement committed on its own, followed by a text edit and followed by a delete, and a moved fix hands the events anchored to it to the nearest fix. For stays it delivers the fix, its delete and the stay in all six orders, interleaves the delete with a stay being stored, and replays with Flink stopped and running, with the graph kept or lost, and after the ledger was lost.
- [test/handler.test.ts](test/handler.test.ts) forwards a `trip_delete` with its tombstone before any record of the batch is written, also on every retry of a batch that a graph refusing every call fails, and forwards one already graphed without writing the tombstone of a restored trip again. It forwards the edits and deletes of a batch whose write fails on every retry, behind the records stored before the failure, and again with the batch once it is written.
- [test/handler-deployed.test.ts](test/handler-deployed.test.ts) runs the deployed handler with its own dependencies, with a stand-in graph and Kafka producer, and checks that the bot job and the forwarded record keep the `wos-request-id` header, and that a cold start forwards a `trip_delete` before it creates the uniqueness rules.
- [live-publisher/test/trip-delete-graph-down.test.ts](../live-publisher/test/trip-delete-graph-down.test.ts) feeds what this handler forwards while the graph is unreachable to the live-publisher, which takes the page down with one CloudFront invalidation.
- [live-publisher/test/revisions-graph-down.test.ts](../live-publisher/test/revisions-graph-down.test.ts) does the same with edits and deletes of a trip and of events outside a trip: the pages are rebuilt from the archive with the changes, the same on every retry.
- [test/replies.int.test.ts](test/replies.int.test.ts) compares a trip whose `@bot` question was deleted with one where it was never asked: the reply before the delete, after it, both after the delete, and late uploads in three shuffles. It also delivers the delete and the reply twice, crashes between removing the reply and the question, replays with `--reset` over a reply an older version left, and races a tripped and an untripped reply against their question's delete. It deletes the question of an untripped reply stored before its question, as a replay can store it, and of one stored with neither `replyTo` nor an edge, and deletes again a question that an older version deleted without its reply.
- [test/trip-delete.int.test.ts](test/trip-delete.int.test.ts) removes a trip of 2,500 events in batches, crashes between two batches and after the removal, delivers the trip's events and stays after the delete, interleaves the delete with a stay being stored, and replays with the graph kept, lost or restored from before the delete, and with the ledger kept or lost.
- [src/chains.ts](src/chains.ts), [src/runs.ts](src/runs.ts) and [src/labels.ts](src/labels.ts) must keep 100% branch coverage. The unit tests reach it without Docker.
