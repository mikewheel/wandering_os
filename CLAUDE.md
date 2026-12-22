# Wandering OS

Field-data platform: iOS capture app → Kafka event bus → S3 archive + graph DB
(AuraDB default, Neptune alternative) → MCP + bot + live-published trip pages.
Spec: docs/PRD.md — read the relevant work-block section plus §2–§3 before any
task.

## Invariants (do not violate)

- Kafka (`wos.events.v1`) is the only path between ingest and consumers; S3 is
  the permanent archive; the graph must always rebuild via `just replay`.
- `/v1/produce` accepts the v0.1.0 app payload forever — golden fixtures prove
  it. **The real v0.1.0 wire shape** (see `services/shared/fixtures/`) is
  `{id, type, createdAt, text?, metadata?, blob?}` with the binary multipart
  part named `blob` and legacy type names (`locationStream`, `sensorSnapshot`,
  `llm`, `video`). The PRD's §3.2 sketch is normative for the canonical
  envelope; the fixtures are normative for what the *v0.1.0* app sent (today's
  app sends the canonical envelope with the binary part named `attachment`,
  but the legacy shape stays accepted forever).
- Device `createdAt` is authoritative for ordering; the graph-writer splice
  path must keep both spines (NEXT, TRACK) correct for out-of-order arrivals.
- Friend-facing surfaces (MCP, published pages, live.json) never expose device
  metadata or privacy-zone coordinates.
- TDD: failing test first for `services/`, `flink/`, `web/src/lib`. Coverage
  gates per PRD §15 are CI-blocking.
- FinOps invariants (PRD §16): every resource tagged project/stack/env (synth
  test enforces); budgets + anomaly alerts stay wired; no NAT gateways, no MSK;
  any new always-on resource needs a §16.1 cost-table entry in the same PR.

## Conventions

- TypeScript server-side (ESM, strict); zod schemas in `services/shared` are
  the single event contract — import, never redefine. Flink is Java 17 +
  Gradle in `flink/`.
- CDK: one stack per PRD §5.1 row; `cdk synth` green before any commit.
- Kafka consumers are idempotent; every consumer ships a duplicate-delivery
  test before its handler logic.
- Graph dialect follows `graphMode`: `aura` (default) = full Cypher via
  neo4j-driver executeRead/executeWrite; `neptune` = openCypher subset. All
  access goes through `services/shared/src/graph.ts`. Integration tests hit a
  Neo4j testcontainer (locally and in CI); set `WOS_GRAPH_URI` to point a run
  at an external instance instead, tripId prefix `test-`, with teardown.
- Swift: match existing app style; SwiftUI + SwiftData; no new deps unasked.
  The Xcode project uses synchronized folders — new Swift files under
  `app/BasicEventProducer/` are picked up automatically.

## Commands

- Deploy: `just bootstrap-*` for the first deploy / break-glass (see
  docs/GETTING_STARTED.md). After go-live, CI (`*-ci.yml`) runs tests on every
  PR and push to main, but deploys do NOT auto-run on merge — dispatch the
  manual `*-deploy.yml` workflow to ship (e.g. `gh workflow run
  backend-deploy.yml --ref main`). No hand-run `cdk deploy` recipe — it would
  skip the account guard.
- `just live-up | live-down | replay | trace <eventId> | publish --trip <id> | flash`
- `npm test --workspaces` · `cd web && npm run dev` · `flink/gradlew -p flink test`

## Verify against docs (don't trust memory)

- Anthropic SDK/models: https://docs.claude.com/en/docs_site_map.md
- MCP SDK: modelcontextprotocol.io · Aura/neo4j-driver: neo4j.com/docs
- MSF + Neptune (if graphMode=neptune): AWS docs
- Confluent ESM auth: AWS Lambda self-managed-Kafka event source docs
