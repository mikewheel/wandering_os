# Live-publisher (`services/live-publisher`)

This service (`@wos/live-publisher`) keeps a trip's public web page fresh while the trip is happening. It is a Kafka consumer: every time new events reach the bus, it regenerates that trip's published files — throttled to at most one rebuild per 45 seconds per trip. All actual publishing logic (privacy scrubbing, route simplification, image encoding, file shapes) lives in [`@wos/publisher`](../publisher/README.md) and is imported; this package only adds the Kafka decoding, the per-trip debounce, and the merge of live statistics computed by Flink. One core, two triggers — the live page and the final page can never drift.

**Production status:** the live-publisher has run in production, triggered so far only by test fixture events on the bus. No real trip has run through it yet; the full live-trip flow is integration-tested, not yet exercised on a real trip.

## How it fits

- **Consumes** two Kafka topics (a Kafka topic is a durable, ordered message log that independent readers consume at their own pace):
  - `wos.events.v1` — every captured event, as canonical envelopes (consumer group `wos-live-publisher`);
  - `wos.derived.v1` — `live_stats.v1` records from the Flink stream job (consumer group `wos-live-publisher-derived`).

  Each topic feeds the Lambda through its own event source mapping — AWS's built-in poller that reads a topic and invokes the function with batches of records (batch size 100, 2-second max batching window). Two mappings because a Kafka event source mapping takes exactly one topic, and AWS identifies a mapping by broker endpoints plus consumer group ID — reusing one group across two topics is rejected ([infra/lib/web-stack.ts](../../infra/lib/web-stack.ts)).
- **Reads** the same sources as the final-pass publisher: the trip graph (primary), the S3 event archive (fallback), the privacy-zones DynamoDB table, and photo originals from the assets bucket.
- **Writes** the same blog-bucket files: `trips/<tripId>/live.json` (Cache-Control `no-cache`, and caching disabled for it at CloudFront — the viewer polls this file), a refreshed `trips/<tripId>/data.json` (30-second TTL), and any photo variants not yet published. Each rebuild also upserts the trip's entry in the bucket-wide `trips/index.json` listing that the viewer's footer trip switcher reads — the upsert lives in the shared `publishTrip` core ([services/publisher](../publisher/README.md)), and it skips the write when the entry is unchanged. Finally, it keeps a per-trip debounce marker in the DynamoDB ledger table (item `TRIP#<tripId>` / `PUBLISH`).
- **On failure**: a batch that keeps failing is recorded on the shared SQS dead-letter queue — the failure destination receives batch metadata (topic, partition, offset range), not the payloads, which stay on the topic and in the S3 archive. A CloudWatch alarm fires when consumer lag (the `OffsetLag` metric) stays above 1,000 records for 30 minutes.

Commands:

```bash
cd services/live-publisher && npm test   # vitest, entirely in-memory — no Docker, no AWS
npm run typecheck                        # tsc --noEmit
```

There is no manual trigger: the handler runs whenever the event source mappings deliver records. Deploys ship via CI on merge to main.

## What one invocation does

The handler ([src/live.ts](src/live.ts)) receives a batch of records from either topic and:

1. **Sorts records into two kinds.** `live_stats.v1` records are parsed leniently — a malformed one logs a warning and is skipped, because stats are an ephemeral garnish. Everything else must be a valid event envelope; a poison record throws, which makes the mapping retry and eventually dead-letter the batch, because envelopes are the contract. Events without a trip ID are ignored.
2. **Groups by trip** and checks the debounce marker: if this trip was published less than `WOS_DEBOUNCE_SEC` (default 45) seconds ago, it skips the rebuild — but still saves the freshest stats so they are not lost. `trip_start` and `trip_end` bypass the debounce, and `trip_end` forces the page to `status: "archived"` immediately, even before the graph has caught up — the bus is faster than the graph-writer, and without the override a friend refreshing at trip end would briefly see a "live" page for a finished trip.
3. **Rebuilds the page** through the shared `publishTrip` core — zone scrub included, every time — and writes the new debounce marker.

Duplicate delivery is safe by construction: regeneration is a pure overwrite of the same S3 keys from the source of truth, so a redelivered batch either lands inside the debounce window (skipped) or rewrites identical content (and the `trips/index.json` upsert compares before writing, so it too is a no-op). The duplicate-delivery test ([test/duplicate.test.ts](test/duplicate.test.ts)) proves it, per the repo-wide consumer convention.

### Live stats from Flink

An Apache Flink job (a stream-processing program on AWS Managed Service for Apache Flink) watches the event stream and emits a `live_stats.v1` record per 60-second window onto `wos.derived.v1`:

```json
{ "schema": "live_stats.v1", "tripId": "0cd83122-…", "windowEnd": "2026-07-02T16:44:00.000Z",
  "kmSoFar": 3.241, "paceMinPerKm": 11.42, "counts": { "location_stream": 57, "photo": 2 } }
```

[src/stats.ts](src/stats.ts) normalizes this — `kmSoFar` becomes `km`, and the per-window `counts` sum to `events` (so while Flink stats are merged, the `events` figure in `live.json` is the latest window's count, not the trip total) — and merges it into `live.json`. `paceMinPerKm` appears only once a Flink stats record has arrived; a final-pass publish writes `live.json` without it. Because the two event source mappings invoke the handler concurrently, stats merge with "newest `windowEnd` wins" under a conditional DynamoDB write ([src/markers.ts](src/markers.ts)) — a plain overwrite from the events-topic invocation could otherwise clobber a newer window written by the derived-topic invocation. The resulting `live.json`:

```json
{
  "status": "live",
  "lastEventAt": "2026-07-02T16:43:41.886Z",
  "headEventId": "59ff3c68-eb7b-86e9-8b4f-e2e49a0bd3de",
  "stats": { "km": 3.241, "days": 1, "events": 59, "paceMinPerKm": 11.42 }
}
```

### Images, and how sharp gets bundled

Photos go through the shared sharp pipeline (sharp is a Node.js image-processing library with native binaries): a 1600 px web JPEG plus a 320 px thumbnail, EXIF stripped by the re-encode. The `skipExisting` fast path is enabled here — a cheap S3 HEAD request on the already-published variant recovers its dimensions without re-encoding, since a live page rebuilds every 45 seconds and asset keys are addressed by event ID. Because sharp's native binaries are per-platform npm packages that the bundler cannot inline, `sharpLinuxBundling()` ([infra/lib/bundling.ts](../../infra/lib/bundling.ts)) pins the staged install to Lambda's linux-x64 platform and fails the deploy if the linux binary is missing — before that fix (July 2026), a deploy from a Mac staged macOS binaries and the function crashed at startup, dead-lettering every record.

## What friends never see

Everything the [final-pass publisher's privacy section](../publisher/README.md#what-friends-never-see) guarantees applies unchanged here, because this service runs the same core: privacy zones are loaded fresh from DynamoDB on every rebuild (in-zone coordinates are dropped or masked), EXIF metadata — GPS, device make, model, serial — never survives the image re-encode, only whitelisted event types publish (no raw location ticks, sensor data, video, or LLM exchanges), and the strict output schema structurally rejects device metadata.

## Configuration

| Variable | Required | Meaning |
|---|---|---|
| `WOS_WEB_BUCKET` | yes | Blog bucket the files are written to. |
| `WOS_ASSETS_BUCKET` | yes | Bucket holding photo originals. |
| `WOS_ZONES_TABLE` | yes | DynamoDB privacy-zones table; the handler refuses to start without it. |
| `WOS_LEDGER_TABLE` | yes | DynamoDB table holding the per-trip `TRIP#<id>` / `PUBLISH` debounce marker. |
| `WOS_DEBOUNCE_SEC` | no (default 45) | Debounce window in seconds. Also the cost kill-switch lever (PRD §16.7): raise to 300 to cut regeneration cost under load. |
| `WOS_ARCHIVE_BUCKET` | one of these two | S3 event archive — the graph-free fallback trip source. |
| `WOS_GRAPH_SECRET_ARN` | one of these two | Secrets Manager ARN resolved at cold start into `WOS_GRAPH_URI` / `WOS_GRAPH_USER` / `WOS_GRAPH_PASSWORD` for the primary graph source. |
| Confluent Kafka secret | deploy-time | BASIC_AUTH credentials for the two event source mappings, wired in [infra/lib/web-stack.ts](../../infra/lib/web-stack.ts). |

Why the debounce marker lives in DynamoDB rather than a small S3 file: the marker read sits on the hot path of every invocation and must not fight CloudFront caching, and it lands next to the trip's existing state row, so no new table ([src/markers.ts](src/markers.ts)).

## Where to look next

- [services/publisher](../publisher/README.md) — the shared publishing core: scrubbing, decimation, the image pipeline, and the output contract in detail.
- [services/shared](../shared/README.md) — the envelope schema and Kafka decoding this consumer relies on.
- [infra/lib/web-stack.ts](../../infra/lib/web-stack.ts) — Lambda sizing, event source mappings, CloudFront cache behaviors, and the OffsetLag alarm.
- [docs/PRD.md](../../docs/PRD.md) §9.3 — the live-publish spec. Diagram index: [docs/diagrams](../../docs/diagrams/README.md).
