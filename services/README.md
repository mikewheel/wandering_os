# Services

The server side of Wandering OS: seven services and one shared library, each an npm workspace in TypeScript (ESM, strict). Every service runs as AWS Lambda functions. They accept events from the iPhone app, archive them, build a graph from them, publish trip pages, answer questions over MCP, and reply to `@bot` messages.

![Containers and the data flow between them](../docs/diagrams/c4-containers.svg)

## Workspaces

| Workspace | Entry point | Triggered by | Writes |
|---|---|---|---|
| [`@wos/api`](api/README.md) | `handler` in `api/src/{produce,consume,zones,live,trips,health}.ts` | HTTPS requests to `/v1/*` | `wos.events.v1`, assets bucket, ledger and zones tables |
| [`@wos/archiver`](archiver/README.md) | [`archiver/src/handler.ts`](archiver/src/handler.ts) | `wos.events.v1` | Archive bucket |
| [`@wos/graph-writer`](graph-writer/README.md) | [`graph-writer/src/handler.ts`](graph-writer/src/handler.ts) | `wos.events.v1`, `wos.derived.v1` | Graph database, `wos.bot.jobs.v1`, `wos.graphed.v1` |
| [`@wos/responder`](responder/README.md) | [`responder/src/handler.ts`](responder/src/handler.ts) | `wos.bot.jobs.v1` | `bot_reply` events through the API, inbox table |
| [`@wos/live-publisher`](live-publisher/README.md) | [`live-publisher/src/handler.ts`](live-publisher/src/handler.ts) | `wos.graphed.v1`, and a one-minute schedule | Blog bucket |
| [`@wos/publisher`](publisher/README.md) | [`publisher/src/handler.ts`](publisher/src/handler.ts) | `just publish`, `POST /v1/trips/{tripId}/publish` | Blog bucket |
| [`@wos/mcp`](mcp/README.md) | [`mcp/src/handler.ts`](mcp/src/handler.ts) | HTTPS `POST /mcp` from AI clients | Nothing; read-only |
| [`@wos/shared`](shared/README.md) | [`shared/src/index.ts`](shared/src/index.ts) | Imported by every other workspace | The event schema, plus Kafka, graph, token, zone and secret helpers |

## How an event moves through them

1. The app posts an event to `/v1/produce`. The API converts it to the canonical envelope, stamps a receipt id (`seq`), stores any attachment in S3, records the event in the ledger table, and produces it to the Kafka topic `wos.events.v1`. The message key is the trip id, so each trip stays in order on one partition.
2. Two consumers read that topic independently:
   - the archiver writes the envelope to S3, the permanent record
   - the graph-writer adds it to the trip graph, then forwards the record to `wos.graphed.v1`
3. The live-publisher reads `wos.graphed.v1` and rebuilds the trip's public page, at most once per 45 seconds. Because it reads after the graph-writer, the graph holds a new event before the page is rendered. An event that arrives inside the 45 seconds marks the page pending, and a one-minute schedule rebuilds it. When the graph does not answer, the page is built from the S3 archive and stays pending, and the schedule builds it again once the graph answers. The publishers read edits, deletes and deleted trips from the ledger, so the page follows those at once and while the graph is unreachable too: the graph-writer forwards a `trip_delete` before it writes the batch, and an edit or delete also when that write fails.
4. When the text starts with `@bot`, the graph-writer also copies the event to `wos.bot.jobs.v1`. The responder asks Claude for a reply and posts it to `/v1/produce`, so the reply goes back through step 1.
5. While the [Flink job](../flink/README.md) runs, it reads `wos.events.v1` and emits stays and live statistics to `wos.derived.v1`. The graph-writer stores the stays and forwards both kinds, and the live-publisher shows them.

## The ledger table

The services coordinate through one DynamoDB table. Each consumer updates only its own fields.

| Row (`pk` / `sk`) | Writer | Fields |
|---|---|---|
| `EV#<eventId>` / `META` | API | `status` (`received`, then `produced`), `seq`, `receivedAt`, `s3Key`, and the event as captured: `createdAt` and `located` |
| | archiver | `archivedAt`, `s3EventKey` |
| | graph-writer | `graphedAt`; `located` on a row the API wrote before it recorded the flag |
| `REV#<tripId>` / `<eventId>` | API | The merged edits and deletes of the event: text, time and place, each with the stamp of the edit that set it, and `deletedAt`. With a delete, the capture time of the event: `fixT`, null when it came without coordinates, or `captureT` when its `EV#` row does not say |
| | graph-writer | `fixT`, when the delete came without it |
| `TRIP#<tripId>` / `STATE` | API | name, start and end, `status`, `visibility`, publish and takedown timestamps, and for a `trip_delete` the tombstone `deletedAt` with `visibility: hidden` |
| | graph-writer | Pointers to the first, last and last-located events; `count_<Label>`; the tombstone again when it handles a `trip_delete`, as `just replay` does before it sends anything |
| `TRIP#<tripId>` / `PUBLISH` | live-publisher | Debounce timestamp, the latest Flink statistics, and the mark for a pending rebuild |
| `ATLAS` / `PUBLISH` | live-publisher | Debounce timestamp and pending mark for the homepage atlas |
| `ACTIVE` / `TRIP` | API | The current trip, used to fill `tripId` on v0.1.0 events |

## Kafka consumer conventions

Lambda event source mappings poll Kafka and invoke the function with batches. Delivery is at-least-once, so every consumer must handle duplicates.

| Consumer | What a redelivered record does |
|---|---|
| archiver | Overwrites the same S3 key with the same bytes |
| graph-writer | Returns early when `graphedAt` is set |
| live-publisher | Lands inside the debounce window and leaves one identical rebuild to the schedule, or rewrites identical files |
| responder | Produces a reply with the same event id and overwrites the same inbox row |

- Write the duplicate-delivery test before the handler logic.
- Use one mapping and one consumer group per topic. AWS identifies a mapping by broker and group, so a consumer with two topics adds a suffix for the second (`wos-graph-writer-derived`).
- Throw on records that fail to parse. Lambda retries the batch, then sends its topic, partition and offsets to the SQS queue `wos-events-dlt`. The payload stays on the Kafka topic. An alarm fires when the queue holds one message.
- A second alarm fires when a consumer's `OffsetLag` stays above 1,000 for 30 minutes.

The mapping, dead-letter wiring and lag alarm come from the `KafkaConsumer` construct in [infra/lib/kafka-consumer.ts](../infra/lib/kafka-consumer.ts). The live-publisher wires the same pieces in [infra/lib/web-stack.ts](../infra/lib/web-stack.ts).

## Tests

```bash
npm test --workspaces --if-present      # everything, from the repo root
npm test --workspace services/api       # one workspace
npm run typecheck --workspaces --if-present
```

- Unit tests run without AWS or Docker.
- Integration tests in `shared`, `graph-writer`, `publisher`, `mcp` and `responder` start Neo4j or Redpanda containers, and skip themselves when Docker is down.
- Set `WOS_GRAPH_URI`, `WOS_GRAPH_USER` and `WOS_GRAPH_PASSWORD` to run the `graph-writer`, `publisher`, `mcp` and `responder` suites against an existing Neo4j. Test trips use the id prefix `test-` and are removed afterwards.
- `publisher/test/assets.exif.test.ts` needs `exiftool` (`brew install exiftool`) and skips without it.
- CI adds `-- --coverage`, which enforces 80% line coverage per workspace and 100% branch coverage on `shared/src/envelope.ts`, `publisher/src/scrub.ts`, `publisher/src/media.ts`, `mcp/src/scrub.ts`, and `chains.ts`, `runs.ts` and `labels.ts` in `graph-writer/src`.

## Adding a service

1. Create `services/<name>/` with `package.json` (named `@wos/<name>`, depending on `@wos/shared`), `tsconfig.json` and `vitest.config.ts`. The [archiver](archiver/) is the smallest one to copy. Run `npm install` at the root to link it.
2. In `src/handler.ts`, export a factory that takes its dependencies (`create<Name>Handler(deps)`) and a `handler` that builds them on cold start. Tests call the factory with fakes.
3. Read configuration with `resolveSecretEnv()` from `@wos/shared`, so secrets resolve when the function starts.
4. Import event schemas, topic names and zone logic from `@wos/shared`.
5. Add the function to a stack in [infra/lib](../infra/lib/), using `KafkaConsumer` with a new consumer group if it reads a topic. `npm test --workspace infra` checks tags, log groups and cost rules.
6. Add a row to the cost table in [docs/PRD.md](../docs/PRD.md) §16.1 if the resource is always on.

Deploys go through the `backend-deploy` workflow: `gh workflow run backend-deploy.yml --ref main`.
