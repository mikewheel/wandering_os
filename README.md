# Wandering OS

Field-data platform: an iOS capture app feeds a Kafka event bus; consumers
project every event into an S3 archive (permanent system of record), a
knowledge graph (spatial `TRACK` + temporal `NEXT` spines), a live-published
trip viewer, and an always-on MCP server so friends' AI tools can query trips.
An `@bot` mention gets a Claude reply back in the phone's Inbox.

Full spec: **[docs/PRD.md](docs/PRD.md)** (v1.2). Working agreements:
[CLAUDE.md](CLAUDE.md).

## Layout

| Path | What |
|---|---|
| `app/` | SwiftUI iOS field app (formerly "Basic Event Producer") — see [app/README.md](app/README.md) |
| `infra/` | AWS CDK stacks (TypeScript) — PRD §5.1 |
| `services/shared` | zod event contract, ids, geo, graph client — the single source of schema truth |
| `services/api` | `/v1/produce` · `/v1/consume` · `/v1/privacy-zones` handlers |
| `services/{archiver,graph-writer,live-publisher,responder,mcp,publisher}` | Kafka consumers + MCP server + publishers |
| `flink/` | `wos-stream-intelligence` (Java 17, DataStream API) — stays + live stats |
| `web/` | Vite + React trip viewer (MapLibre, brushed-and-linked map + slideshow) |
| `tools/` | replay · import-photos · fixtures · mint-token · flash.sh · mock server |

## Quick start

```bash
npm ci                      # bootstrap all TS workspaces
npm test                    # every workspace test suite
just --list                 # ops commands (deploy, replay, publish, flash…)
```

The event contract (PRD §3) lives in `services/shared` — golden fixtures
guarantee the shipped v0.1.0 app payload is accepted forever.
