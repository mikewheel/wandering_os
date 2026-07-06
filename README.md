# Wandering OS

Wandering OS is a personal travel-logging platform. An iPhone app records a trip
as it happens — locations, photos, videos, voice notes — and streams every capture
to a small cloud pipeline that archives it permanently, builds a queryable
map-and-timeline graph of the trip, and publishes a web page friends can watch
live. Friends can also connect an AI assistant to the trip data over MCP (the
Model Context Protocol, an open standard that lets AI tools call external
services) and ask questions in plain language. Mentioning `@bot` in a note from
the phone gets a Claude-written reply back in the app's Inbox.

Live URLs:

- Trip pages: <https://travel.michaelwheeler.ai>
- API: <https://api.travel.michaelwheeler.ai> (try `/v1/health`)
- MCP endpoint: <https://travel.michaelwheeler.ai/mcp>

Full spec: [docs/PRD.md](docs/PRD.md) (v1.2) · operator runbook:
[docs/GETTING_STARTED.md](docs/GETTING_STARTED.md) · graph queries:
[docs/queries.md](docs/queries.md) · working agreements: [CLAUDE.md](CLAUDE.md)

Deep dives: [the data model, told as a story](docs/DATA_MODEL.md) ·
[how software ships](docs/DELIVERY.md) ·
[monitoring and where to look when something breaks](docs/OBSERVABILITY.md) ·
[a guided tour of the tests](docs/TESTING.md) ·
[identity, tokens, and security](docs/SECURITY_IAM.md)

## How the pieces fit

```
phone → POST /v1/produce → Kafka wos.events.v1 ─┬→ archiver → S3 (system of record)
                                                ├→ graph-writer → AuraDB graph
                                                │     └→ @bot mention → wos.bot.jobs.v1 → responder → Claude → phone Inbox
                                                ├→ live-publisher → data.json / live.json → S3 → CloudFront
                                                └→ Flink (during live trips) → stays + live stats → wos.derived.v1
friends' AI clients → CloudFront /mcp → MCP server → graph (read-only, privacy-scrubbed)
```

Kafka (a durable message log) is the only path between ingest and consumers.
S3 is the permanent archive; the graph can always be rebuilt from it with
`just replay`.

![Container diagram of Wandering OS](docs/diagrams/c4-containers.svg)

Diagram index, sources, and editable Lucid versions: [docs/diagrams](docs/diagrams/README.md)

## Folder map

| Path | What it is |
|---|---|
| [app/](app/README.md) | SwiftUI iPhone capture app: trips, offline outbox, location profiles, privacy zones, Inbox, Blog tab |
| [services/](services/README.md) | Server-side overview: the eight TypeScript workspaces below, Kafka consumer conventions, test commands |
| [services/shared/](services/shared/README.md) | The single event contract: zod schemas (runtime type validation), v0.1.0 back-compat, Kafka and graph clients, tokens, zones |
| [services/api/](services/api/README.md) | HTTP ingest API: `/v1/produce`, `/v1/consume`, `/v1/privacy-zones`, `/v1/health` |
| [services/archiver/](services/archiver/README.md) | Copies every event from Kafka into the S3 archive |
| [services/graph-writer/](services/graph-writer/README.md) | Projects events into the graph; keeps time and route order correct when events arrive late |
| [services/mcp/](services/mcp/README.md) | Public MCP server: eight read-only tools over the trip graph |
| [services/responder/](services/responder/README.md) | The `@bot`: reads trip context and photos, calls Claude, replies to the phone's Inbox |
| [services/live-publisher/](services/live-publisher/README.md) · [services/publisher/](services/publisher/README.md) | Live and final-pass trip-page publishing, with EXIF (embedded GPS) stripping and privacy-zone scrubbing |
| [web/](web/README.md) | Trip viewer (React + MapLibre): linked map, cards, and timeline; live and owner modes |
| [flink/](flink/README.md) | Stream job (Java): detects stays (places you lingered) and computes live stats while a trip runs |
| [infra/](infra/README.md) | AWS CDK stacks defining every cloud resource, with cost guardrails |
| [bootstrap/](bootstrap/README.md) | First-deploy and break-glass scripts (`just bootstrap-*`); after go-live, changes ship by dispatching the deploy workflows |
| [tools/](tools/README.md) | Operator CLIs: replay, retroactive photo import, token admin, device flashing, cost report |
| [docs/diagrams/](docs/diagrams/README.md) | Rendered architecture diagrams (Mermaid SVGs) and links to the editable Lucid originals |

## Quick start

```bash
npm ci && npm test --workspaces   # every TypeScript workspace (Docker needed for container tests)
./gradlew -p flink test           # the Flink suite (no Docker)
cd web && npm run dev             # the trip viewer against committed fixtures — no backend needed
just flash                        # build + install + launch on a connected iPhone
```

There is no full local stack. Local development is three separate islands: a
mock server for the app ([tools/mock_server.py](tools/mock_server.py)), a
Kafka-compatible broker plus Flink for the stream job
([flink/dev/docker-compose.yml](flink/dev/docker-compose.yml)), and committed
fixtures for the viewer. Integration tests stand in for end-to-end runs.

## Ask Mike's trips anything (friends)

Connect once — reads are public, no token needed:

```bash
claude mcp add --transport http wandering-os https://travel.michaelwheeler.ai/mcp
```

Then try:

1. "Where's Mike right now?"
2. "Give me the 60-second recap of Mike's trip."
3. "Narrate Mike's Tuesday like a nature documentary. He is the wildlife."

More prompts and ground rules: [services/mcp/README.md](services/mcp/README.md).

## FAQ

**Where do I start reading?** This page, then the README of the folder you care
about (table above). The full product spec is [docs/PRD.md](docs/PRD.md);
day-to-day operations live in [docs/GETTING_STARTED.md](docs/GETTING_STARTED.md).

**How do I deploy a change?** Merge to `main` (CI runs the tests
automatically), then dispatch the matching deploy workflow — for example
`gh workflow run backend-deploy.yml --ref main`. Merging alone deploys
nothing; there is deliberately no hand-run deploy command either. Details in
[docs/DELIVERY.md](docs/DELIVERY.md); first deploy and break-glass use the
`just bootstrap-*` scripts in
[docs/GETTING_STARTED.md](docs/GETTING_STARTED.md).

**Where are the diagrams?** Rendered SVGs and their editable Lucid sources are
indexed in [docs/diagrams](docs/diagrams/README.md).

**What does it cost to run?** A few dollars a month while idle (July 2026
spend so far: about $1). The Flink job costs about $5.30 per day, so it runs
only during live trips (`just live-up` / `just live-down`). A $60/month budget
emails at 50/80/100 percent, and a $150 billing alarm backs it up (its
notification path currently has a gap — see
[docs/OBSERVABILITY.md](docs/OBSERVABILITY.md)); the cost model is
[docs/PRD.md](docs/PRD.md) §16.

**Is my location public?** Trip data is public by design, but privacy zones drop
or mask any capture near sensitive places, published photos have embedded GPS
metadata stripped, and friend-facing surfaces never expose device metadata or
coordinates inside a zone. See [docs/PRD.md](docs/PRD.md) §7.

## Status

All work blocks WB-1 through WB-8 are built, tested, and deployed to AWS (live
since July 3, 2026). No real trip has been published yet: the final-pass
publisher and the `@bot` responder are integration-tested but have not run in
production. WB-9 (on-device intelligence) is deliberately unbuilt — it needs
Apple Intelligence hardware (iPhone 15 Pro or newer); the envelope fields it
would use (`meta.draftCaption`, `meta.tags`) are already reserved. Two owner
controls — triggering the final-pass publish from the phone, and taking a
published trip down — are proposals only, no code yet:
[docs/PUBLISH_TRIGGER_PLAN.md](docs/PUBLISH_TRIGGER_PLAN.md) and
[docs/UNPUBLISH_PLAN.md](docs/UNPUBLISH_PLAN.md).
