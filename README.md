# Wandering OS

Field-data platform: an iOS capture app feeds a Kafka event bus; consumers
project every event into an S3 archive (the permanent system of record), a
knowledge graph (spatial `TRACK` + temporal `NEXT` spines), live-published
trip pages, and an always-on MCP server so friends' AI tools can query trips.
An `@bot` mention gets a Claude reply back in the phone's Inbox. Old photo
archives import retroactively as first-class trips.

Full spec: **[docs/PRD.md](docs/PRD.md)** (v1.2) · working agreements:
[CLAUDE.md](CLAUDE.md) · graph queries: [docs/queries.md](docs/queries.md) ·
go-live: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) · day-2 (tokens, logins,
first trip): [docs/GETTING_STARTED.md](docs/GETTING_STARTED.md)

```
phone → POST /v1/produce → Kafka wos.events.v1 ─┬→ archiver → S3 (system of record)
                                                ├→ graph-writer → AuraDB (NEXT + TRACK spines)
                                                │     └→ @bot → wos.bot.jobs.v1 → responder → Claude → Inbox
                                                ├→ live-publisher → data.json/live.json → CloudFront
                                                └→ Flink (while live) → stays + live stats → wos.derived.v1
graph → MCP server (always-on) → friends' AI clients
```

## Layout

| Path | What | Tests |
|---|---|---|
| `app/` | SwiftUI iOS field app — trips, location profiles, batching, privacy zones, Inbox, Blog tab ([app/README.md](app/README.md)) | XCTest (29) |
| `services/shared` | The event contract: zod schemas, v0.1.0 back-compat, kafka client, graph client, tokens, zones | vitest (74) |
| `services/api` | `/v1/produce` · `/v1/consume` · `/v1/privacy-zones` · `/v1/health` | vitest (25) |
| `services/archiver` | bus → S3 archive | vitest (5) |
| `services/graph-writer` | bus → graph: fast path + splice, both spines | vitest vs Neo4j container (23) |
| `services/mcp` | always-on MCP server (8 tools, prompts, privacy scrub) | vitest + container |
| `services/responder` | `@bot` replies with vision + interview mode | vitest, mocked Anthropic |
| `services/live-publisher` · `services/publisher` | live + final-pass publishing, EXIF strip, zone scrub | vitest + exiftool |
| `web/` | brushed-and-linked trip viewer (MapLibre), live + owner modes | vitest (63) + Playwright (5) |
| `flink/` | `wos-stream-intelligence`: stay detector + live stats (Java 17 → 11 bytecode for MSF) | JUnit MiniCluster (27) |
| `infra/` | CDK stacks per PRD §5.1 with FinOps guardrails | synth tests |
| `tools/` | replay · import-photos · fixtures · mint-token · flash.sh · cost-report | vitest |

## Quick start

```bash
npm ci && npm test            # every TS workspace (Docker needed for the container tests)
./gradlew -p flink test       # Flink MiniCluster suite
cd web && npm run dev         # the viewer against committed fixtures — fully offline
tools/flash.sh                # build + install + launch on a connected iPhone
```

Deploying for real (Confluent + AuraDB + AWS) is a ~30-minute operator
runbook: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md). Everything after the
deploy — tokens, phone/browser login, the first trip — is
[docs/GETTING_STARTED.md](docs/GETTING_STARTED.md).

## Ask Mike's trips anything (friends)

Connect once — reads are public, no token needed:

```bash
claude mcp add --transport http wandering-os https://travel.michaelwheeler.ai/mcp
```

Then try (the full 22-prompt book is in PRD §12; the top eight ship as
slash-command prompts in your client):

1. "Where's Mike right now?"
2. "What's the latest thing Mike saw? Show me."
3. "Give me the 60-second recap of Mike's trip."
4. "Pick his best photo of the day and tell me why you think he took it."
5. "Narrate Mike's Tuesday like a nature documentary. He is the wildlife."
6. "You're a noir detective. Reconstruct his afternoon strictly from the evidence."
7. "Where did he dwell longest, and what did he capture there?"
8. "Quiz me: read me a caption, I guess the neighborhood. Three rounds, keep score."

## Status

All work blocks WB-1 … WB-8 are implemented and tested. **WB-9 (on-device
intelligence) is deliberately not built** — it requires Apple Intelligence
hardware (iPhone 15 Pro+); the envelope fields it needs (`meta.draftCaption`,
`meta.tags`) are already reserved. First deploy + the SF-outbox drain are
operator steps (see the runbook, then
[docs/GETTING_STARTED.md](docs/GETTING_STARTED.md)).
