# Services

This directory is the server side of Wandering OS: seven deployed services plus one shared
library, each an npm workspace written in TypeScript (ESM, strict). Every service runs as
one or more AWS Lambda functions — small pieces of code AWS starts on demand, so nothing
here is a long-running server. Together they take every event the iPhone app captures and
archive it, index it into a graph database, publish trip web pages from it, answer
questions about it, and reply when the owner messages the bot.

## How the services fit together

The iPhone app posts events over HTTPS to the API service. Every accepted event is
published to the Kafka topic `wos.events.v1` — a Kafka topic is a durable, ordered log
that many independent readers consume at their own pace. That topic is the only path
between ingest and everything downstream: the archiver copies each event to S3 (the
permanent record), the graph-writer projects each event into a Neo4j graph of trips, days,
and places, and the live-publisher regenerates the public trip page while a trip is
running. Two services face outward instead of consuming Kafka: the MCP server answers
read-only questions from AI clients, and the publisher rebuilds a finished trip's page on
demand. The responder closes the loop — it consumes bot jobs (queued `@bot` questions)
from Kafka and posts its reply back through the same API front door, so a bot reply is
archived, graphed, and published exactly like a phone-authored event.

![C4 container diagram of the Wandering OS services](../docs/diagrams/c4-containers.svg)

Diagram index, sources, and editable Lucid versions: [docs/diagrams](../docs/diagrams/README.md)

Deployment is wired in [infra/](../infra/) — AWS CDK code (infrastructure defined in
TypeScript, one CloudFormation stack per subsystem) — and ships via CI on merge to main;
nobody runs `cdk deploy` by hand after the first bootstrap.

## The golden rule: one event contract

Every event shape lives in [services/shared](shared/README.md) and nowhere else. The
canonical envelope, the legacy v0.1.0 wire shape the shipped app still sends, the
event-type enum, topic names, token entries, and privacy-zone geometry are all defined
once — as zod schemas (zod is a TypeScript library that validates data at runtime and
derives the static types from the same definition) and typed constants — in
[services/shared/src/schema.ts](shared/src/schema.ts),
[services/shared/src/kafka.ts](shared/src/kafka.ts),
[services/shared/src/tokens.ts](shared/src/tokens.ts), and
[services/shared/src/zones.ts](shared/src/zones.ts). Services import these; they never
redefine them. If two services ever disagreed about what an event looks like, the pipeline
would corrupt silently — so the contract has exactly one home, and golden fixtures in
[services/shared/fixtures](shared/fixtures/) prove the API accepts the old app's payloads
forever.

## The eight workspaces

| Workspace | Role | Inputs | Outputs |
|---|---|---|---|
| [`@wos/shared`](shared/README.md) | The contract library: event schemas, Kafka and graph clients, tokens, privacy zones. A library, not a deployed service. | — (imported by everything below) | — |
| [`@wos/api`](api/README.md) | The HTTP front door the iPhone app talks to: four Lambdas behind one API Gateway. | `POST /v1/produce`, `GET /v1/consume`, `GET`/`PUT /v1/privacy-zones`, `GET /v1/health` | Kafka topic `wos.events.v1`; assets bucket (`assets/<eventId>/attachment.<ext>`); DynamoDB ledger |
| [`@wos/archiver`](archiver/README.md) | Copies every event to S3, the permanent record `just replay` rebuilds from. | Topic `wos.events.v1` (group `wos-archiver`) | Archive bucket (`events/yyyy/mm/dd/<eventId>/event.json`) |
| [`@wos/graph-writer`](graph-writer/README.md) | Projects every event into the trip graph; republishes `@bot` questions as bot jobs. | Topics `wos.events.v1` (group `wos-graph-writer`) and `wos.derived.v1` (group `wos-graph-writer-derived`) | Graph writes (Neo4j AuraDB by default, Amazon Neptune alternative); Kafka topic `wos.bot.jobs.v1` |
| [`@wos/publisher`](publisher/README.md) | Rebuilds one trip's public page files from scratch, on demand (the "final pass"). | Manual invoke with `{"tripId": "..."}` or `just publish --trip <id>`; reads the graph, with an S3-archive fallback | Blog bucket: `trips/<tripId>/data.json`, `trips/<tripId>/live.json`, `trips/<tripId>/assets/*.jpg` |
| [`@wos/live-publisher`](live-publisher/README.md) | Re-runs the same publish core while a trip is live, at most once per 45 seconds per trip. | Topics `wos.events.v1` (group `wos-live-publisher`) and `wos.derived.v1` (group `wos-live-publisher-derived`) | The same blog-bucket files as the publisher |
| [`@wos/mcp`](mcp/README.md) | Read-only endpoint speaking the Model Context Protocol (MCP, the standard AI assistants use to call external tools): friends' AI clients ask about trips. | `POST https://<domain>/mcp`; reads the graph, zones table, and assets bucket | Privacy-scrubbed JSON answers; 15-minute presigned photo links |
| [`@wos/responder`](responder/README.md) | The `@bot` reply bot: gathers trip context and asks Claude for a short travel-companion reply. | Topic `wos.bot.jobs.v1` (group `wos-responder`); reads the graph and assets bucket; calls the Anthropic API | `bot_reply` event via `POST /v1/produce`; DynamoDB inbox item the phone polls |

Status note: the whole pipeline is deployed and live, but the publishing and bot-reply
flows are integration-tested end to end rather than production-proven — no real trip has
been published yet, and the responder has never run in production.

## Consumer conventions

Four of the services (archiver, graph-writer, live-publisher, responder) are Kafka
consumers: Lambda functions fed by an event source mapping, AWS's built-in poller that
reads a topic and invokes the function with batches of records. Delivery is at-least-once,
so the same record can arrive twice. Three rules keep that safe:

- **Every handler is idempotent.** A redelivered record must be a no-op or an identical
  overwrite. Each consumer has a concrete mechanism: the archiver overwrites the same S3
  key; the graph-writer short-circuits on a `graphedAt` marker in the DynamoDB ledger;
  the live-publisher rewrites the same files from the source of truth (or lands inside
  its 45-second debounce window); the responder derives its reply's event ID
  deterministically from the asking event, so a retry produces a duplicate the ledger
  absorbs. Known gap: that guarantee covers the event pipeline, not the responder's
  DynamoDB inbox — a redelivered bot job rewrites the inbox item under a fresh sort key,
  so the phone can show the same reply twice.
- **The duplicate-delivery test comes first.** Every consumer ships a test proving a
  duplicate is harmless before its handler logic — see
  [services/archiver/test/handler.test.ts](archiver/test/handler.test.ts) ("duplicate
  delivery is a clean overwrite") and
  [services/live-publisher/test/duplicate.test.ts](live-publisher/test/duplicate.test.ts).
- **One topic per mapping, per-topic consumer groups.** AWS identifies a self-managed
  Kafka event source mapping by broker endpoints plus consumer group ID — the topic is
  not part of the identity — so a consumer that reads two topics gets a suffixed group
  for the second one (`wos-graph-writer-derived`, `wos-live-publisher-derived`). The
  shared construct [infra/lib/kafka-consumer.ts](../infra/lib/kafka-consumer.ts) enforces
  this for the archiver, graph-writer, and responder; the live-publisher wires the same
  pattern inline in [infra/lib/web-stack.ts](../infra/lib/web-stack.ts).

All four consumers share one failure path: when a batch keeps failing, a record
describing it (topic, partition, offset range — metadata, not the payloads, which stay on
the topic and in S3) is sent to the SQS dead-letter queue `wos-events-dlt`, and a
CloudWatch alarm fires on sustained consumer lag (OffsetLag above 1000 for 30 minutes).

## Running the tests

```bash
npm test --workspaces            # everything, from the repo root
npm test -w services/api         # one workspace (same for any of the eight)
npm run typecheck --workspaces   # tsc --noEmit across all workspaces
```

- Unit tests need no AWS account and no Docker; external services are faked or mocked.
- The integration suites in `services/shared`, `services/graph-writer`,
  `services/publisher`, and `services/mcp` start Docker testcontainers (Neo4j 5 for the
  graph, Redpanda for Kafka) and skip themselves when Docker is not running. To run the
  graph-writer, publisher, and MCP graph suites against an external Neo4j instead, set
  `WOS_GRAPH_URI` (plus `WOS_GRAPH_USER` and `WOS_GRAPH_PASSWORD`); test trips are
  prefixed `test-` and torn down afterward. The shared workspace's own graph suite always
  uses the container.
- One publisher test ([services/publisher/test/assets.exif.test.ts](publisher/test/assets.exif.test.ts))
  needs `exiftool` on the PATH (`brew install exiftool`) and skips itself when it is missing.
- Coverage gates are CI-blocking: 80% of lines everywhere, and 100% branch coverage on
  the privacy- and contract-critical files
  ([services/shared/src/envelope.ts](shared/src/envelope.ts),
  [services/publisher/src/scrub.ts](publisher/src/scrub.ts),
  [services/mcp/src/scrub.ts](mcp/src/scrub.ts),
  [services/graph-writer/src/labels.ts](graph-writer/src/labels.ts)).

## Where to look next

- Each workspace's README (linked in the table above) covers its routes, data shapes,
  configuration, and design decisions.
- [docs/PRD.md](../docs/PRD.md) is the product spec the services implement.
- [infra/](../infra/) holds the CDK stacks that deploy them; [tools/](../tools/) holds the
  operator CLI (`just replay`, `just publish`, token minting); [web/](../web/) is the trip
  viewer that reads what the publishers write.
