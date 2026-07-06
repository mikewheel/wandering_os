# Operator tools (`tools/`)

These are the commands an operator runs from a laptop to work with the live Wandering OS deployment: rebuild the graph from the archive, publish a trip page, manage access tokens, import old photos, start and stop the paid stream job, check costs, and put the iOS app on a phone. Every tool except `mock_server.py` is exposed as a one-line recipe in the repo-root [justfile](../justfile) (`just` is a command runner, like `make` without the build graph; run `just --list` to see them all).

Two kinds of code live here. The TypeScript CLIs in [src/](src) run directly through `tsx` with no build step and share the event contract from `services/shared`. The shell scripts in [bin/](bin) and [flash.sh](flash.sh) wrap the AWS CLI and Xcode; [mock_server.py](mock_server.py) is a dependency-free Python HTTP server.

## How it fits

Except for `flash.sh`, `mock_server.py`, and `import-photos` (which posts to the API with a bearer token, no AWS credentials), every tool needs AWS credentials for the project account (`458443189947`). What they touch: the S3 archive, blog, and assets buckets, the DynamoDB ledger and privacy-zone tables, the SSM parameter `/wos/tokens` (the token allowlist), the Kafka topic `wos.events.v1` in Confluent Cloud, the Managed Service for Apache Flink application `wos-stream-intelligence`, and Cost Explorer. Nothing here deploys infrastructure — first deploys go through [bootstrap/](../bootstrap/README.md), and every later change ships via CI on merge to main.

Diagram index, sources, and editable Lucid versions: [docs/diagrams](../docs/diagrams/README.md) (these tools appear in the delivery-ops diagram embedded in [bootstrap/README.md](../bootstrap/README.md)).

Test the TypeScript CLIs with `cd tools && npm test` (vitest with mocked AWS clients — no AWS account or Docker needed). Type check: `npm run typecheck`.

## Commands

| Command | What it does | Example |
| --- | --- | --- |
| `just replay` | Re-produces archived events from S3 back onto the Kafka topic `wos.events.v1` | `just replay --trip 9b2f61c4-3e8d-4a75-b0c2-5d1f8e7a6b30 --reset` |
| `just publish` | Renders one trip's page data and assets into the blog bucket | `just publish --trip 9b2f61c4-3e8d-4a75-b0c2-5d1f8e7a6b30` |
| `just mint-token` | Creates a bearer token, prints it once, stores only its hash | `just mint-token --role friend --label ada --ttl 30d` |
| `just list-tokens` | Lists every issued token: label, role, hash prefix, expiry, status | `just list-tokens --json` |
| `just revoke-token` | Deletes token entries from the allowlist so they stop working | `just revoke-token --label ada` |
| `just import-photos` | Turns a folder of old geotagged photos into a browsable trip | `just import-photos ~/Photos/iceland --name "Iceland · Sep 2023"` |
| `just live-up` | Starts the Managed Flink stream job for a live trip (billed while running) | `just live-up` |
| `just live-down` | Stops the stream job with a savepoint; back to $0/day | `just live-down` |
| `just cost-report` | Prints the last 30 days of AWS cost grouped by stack, plus cost KPIs | `just cost-report` |
| `just flash` | Builds the iOS app and installs it on a USB-connected iPhone | `just flash Debug` |
| `just test` | Runs every workspace's test suite | `just test` |
| `python3 tools/mock_server.py` | Local mock backend for iOS app development (no `just` recipe) | `python3 tools/mock_server.py 8080` |

The `bootstrap-*` recipes (first deploy and break-glass only) are documented in [bootstrap/README.md](../bootstrap/README.md).

## replay — rebuild consumers from the archive

The graph database is a disposable projection: the permanent record is the S3 archive, and [src/replay.ts](src/replay.ts) is the tool that rebuilds downstream state from it after a disaster or a schema change. It lists every `events/**/event.json` object in the archive bucket (`WOS_ARCHIVE_BUCKET`), parses each against the shared envelope schema (a malformed archive object fails the run), and re-produces the in-scope events to `wos.events.v1` in batches of 100, each message carrying the Kafka header `wos-replay: true`.

Flag semantics:

- `--trip <id>` keeps only envelopes whose `tripId` equals the given id exactly.
- `--since <iso>` keeps only envelopes with `createdAt` at or after the given ISO 8601 timestamp. Both filters can be combined; with neither, the whole archive is replayed.
- Replay order is `seq` order — the receipt ULID (a sortable unique id) stamped at ingest — so events go back onto the bus in the same order the bus originally saw them, not in `createdAt` order.
- `--reset` first removes the `graphedAt` marker from each in-scope row in the DynamoDB ledger (requires `WOS_LEDGER_TABLE`). Without it, the graph-writer's duplicate check skips every already-graphed event, so a plain replay only fills gaps. With it, the writer reprocesses everything in scope. Either way, "rebuild" means idempotent re-merging through the normal writer — never drop-and-recreate.
- `--dry-run` prints the first 10 in-scope envelopes and the total count, then exits without touching the ledger or the bus.

One caveat worth knowing: no consumer currently reads the `wos-replay` header, so replayed events reach all consumers — the archiver (an idempotent overwrite of the same S3 keys), the live-publisher (regenerates identical pages), and the graph-writer. With `--reset`, mentions of the bot are also re-processed into bot jobs; the reply event itself is deduplicated by its deterministic id, though a re-run job can still add a duplicate card to the phone's inbox. The replay logic is unit-tested ([test/replay.test.ts](test/replay.test.ts)); the full path has not yet been needed in production.

Environment: `WOS_ARCHIVE_BUCKET`, Kafka producer settings (`WOS_KAFKA_BROKERS`, `WOS_KAFKA_API_KEY`, `WOS_KAFKA_API_SECRET`), and `WOS_LEDGER_TABLE` for `--reset`.

## publish — final-pass trip publishing

[src/publish.ts](src/publish.ts) is a thin CLI over the same publishing core the publisher Lambda uses. `just publish --trip <id>` reads the trip from the graph (with the S3 archive as fallback), applies privacy zones, strips photo location metadata, and writes `data.json` plus assets under `trips/<id>/` in the blog bucket. `--from-archive` skips the graph entirely and builds from the archive alone — publishing never requires the graph to be up. This flow is integration-tested; no real trip has been published in production yet.

Environment: `WOS_WEB_BUCKET`, `WOS_ASSETS_BUCKET`, `WOS_ZONES_TABLE` (required); graph credentials or `WOS_ARCHIVE_BUCKET` as the source; `WOS_WEB_URL` to print the public page URL.

## mint-token, list-tokens, revoke-token — access management

Wandering OS uses its own small bearer-token scheme instead of a login provider. A token is 32 random bytes; the server stores only its SHA-256 hash, in a JSON array in the SSM parameter `/wos/tokens`. The API checks every request against that allowlist; the MCP checks any token presented to it (anonymous MCP access works without one, at the public tier). These three CLIs ([src/mint-token.ts](src/mint-token.ts), [src/list-tokens.ts](src/list-tokens.ts), [src/revoke-token.ts](src/revoke-token.ts)) are the only writers and the only reader you need.

- `just mint-token --role owner|friend --label <name>` prints the raw token exactly once — store it immediately, it is never shown or stored again — and appends the hash entry. `owner` tokens can write events; `friend` tokens get the trusted MCP tier. Optional expiry: `--ttl 30d` (also `12h`, `90m`) or `--expires 2026-09-01T00:00:00Z`, mutually exclusive. `--dry-run` prints without writing.
- `just list-tokens` prints label, role, hash prefix, mint date, expiry, and active/expired status for every entry; `--json` emits the same as JSON. Read-only, and it can only ever show hashes.
- `just revoke-token --label ada` (exact label) or `--hash 9f86d081` (hash prefix) deletes matching entries. It refuses to remove the last remaining `owner` entry — that would lock the phone, the browser, CI, and the bot out of event writing at once — unless you pass `--force`. Revocation takes effect within five minutes, the servers' allowlist cache window.

## import-photos — retroactive trips

[src/import-photos.ts](src/import-photos.ts) turns a folder of original geotagged photos into a trip, by reading each file's EXIF capture time and GPS position and posting compressed copies (2048 px long edge JPEG — the originals never leave your machine) to the live API as photo events. Every photo's event id is derived from the file's content hash, and the trip id from the set of hashes, so re-running the same import is a no-op rather than a duplicate trip.

```
just import-photos ~/Photos/iceland --name "Iceland · Sep 2023" \
  --endpoint https://api.travel.michaelwheeler.ai/v1/produce --token <owner-token>
```

`--endpoint` and `--token` default to `WOS_PRODUCE_URL` and `WOS_OWNER_TOKEN`; `--dry-run` prints the plan without uploading; `--concurrency` sets the number of parallel uploads (default 3). Photos without a usable EXIF timestamp are skipped with a warning — file modification time is never trusted as a capture time.

## live-up and live-down — the paid stream job

The real-time trip intelligence runs as an Apache Flink job on Managed Flink, and it bills roughly $5.30/day while running — so it runs only during live trips. [bin/live-up.sh](bin/live-up.sh) starts the application `wos-stream-intelligence` (override the name with `WOS_MSF_APP`), restoring from the latest snapshot when one exists so no Kafka history is reprocessed, and waits for it to report RUNNING. [bin/live-down.sh](bin/live-down.sh) stops it gracefully — the service takes a savepoint (a snapshot of the job's state) before stopping, so the next `live-up` resumes where it left off. Both scripts are safe to re-run; they exit early if the application is already in the target state.

## cost-report — the FinOps ritual

[bin/cost-report.sh](bin/cost-report.sh) queries AWS Cost Explorer for the last 30 days, grouped by the `stack` resource tag and filtered to `project=wandering-os`, then prints the whole-account total for comparison, links to the three vendor billing consoles (Confluent, Neo4j Aura, Anthropic), the two unit-economics formulas ($/live-trip-day and $/published-trip), and a monthly checklist.

## flash.sh — app onto the phone

[flash.sh](flash.sh) builds the iOS app with `xcodebuild` and installs and launches it on a USB-connected iPhone with `xcrun devicectl`. Run `just flash` for a Release build or `just flash Debug`. One-time prerequisites: a Mac with Xcode signed into your Apple ID, Developer Mode enabled on the phone, and "Trust This Computer" accepted. If device auto-detection fails, run `xcrun devicectl list devices` and `export WOS_DEVICE=<udid>`.

## mock_server.py — local backend for app development

[mock_server.py](mock_server.py) is a zero-dependency Python HTTP server that stands in for the whole cloud backend while you work on the iOS app. `POST /produce` accepts the app's multipart uploads (a JSON `event` part plus an optional binary `blob` part — it also accepts the canonical `events`/`attachment` part names), prints each event to the terminal, saves binaries to `./received_blobs/`, and answers `{"id": "<uuid>", "status": "accepted"}`. `GET /consume` returns two fixed sample events so the app's Inbox has something to show.

```
python3 tools/mock_server.py 8080
```

Then point the app's Settings at `http://<your-mac-LAN-ip>:8080/produce` and `/consume`, with the phone on the same Wi-Fi network. The deployed API's path is `/v1/produce`; the mock ignores the request path entirely, so either form works. Two cautions: the server binds to all interfaces (`0.0.0.0`), and it prints any `Authorization` header it receives to the terminal — do not point a phone carrying your real owner token at it on an untrusted network.

## Where to look next

- [bootstrap/README.md](../bootstrap/README.md) — first-deploy and break-glass scripts.
- [docs/GETTING_STARTED.md](../docs/GETTING_STARTED.md) — the full runbook from clean account to live trip, including when to run `live-up`, `publish`, and `live-down` around a trip.
- [services/shared](../services/shared) — the event contract these tools import (envelope schema, Kafka helpers, token core).
