# wos-stream-intelligence (WB-8)

One Flink job, two keyed operators over `wos.events.v1`, both writing to
`wos.derived.v1` (PRD §11). Java 17 toolchain, DataStream API, Gradle.

| | |
|---|---|
| Runtime target | Amazon Managed Service for Apache Flink, **Flink 1.20** (the 1.x LTS line) |
| Pinned deps | Flink `1.20.5`, `flink-connector-kafka 3.4.0-1.20`, `aws-kinesisanalytics-runtime 1.2.0` |
| Bytecode | `--release 11` — the MSF 1.20 runtime executes on **Corretto 11**; a Java-17 class file dies there with `UnsupportedClassVersionError`. Build JDK is still the 17 toolchain (auto-provisioned). |
| Artifact | `./gradlew shadowJar` → `build/libs/wos-stream-intelligence-all.jar` (uploaded by `.github/workflows/flink.yml`) |
| Tests | `./gradlew test` — JUnit 5 + Flink MiniCluster harness, headless, no Docker |

## Output contract on `wos.derived.v1`

Two record kinds share the topic. Consumers (graph-writer, live-publisher)
discriminate like this:

1. **Stays** — full canonical §3.2 envelopes with `"type": "stay"` and
   `"schema": 1` (a number). Graph label `:Event:Stay:Geo:Derived`.

   ```json
   {"schema": 1,
    "eventId": "<uuid, sha256(tripId|startIso|endIso), version nibble 8>",
    "type": "stay", "createdAt": "<cluster start ISO>", "tzOffsetMin": null,
    "tripId": "<tripId or null>", "streamSessionId": null, "text": null,
    "meta": {"lat": <centroid>, "lon": <centroid>,
             "start": "<ISO>", "end": "<ISO>", "durationMin": <int>}}
   ```

2. **Live stats** — *not* envelopes; `"schema"` is the string
   `"live_stats.v1"`. Merged into `live.json` by the live-publisher.

   ```json
   {"schema": "live_stats.v1", "tripId": "…",
    "windowEnd": "<ISO>", "kmSoFar": 3.421, "paceMinPerKm": 11.31,
    "counts": {"location": 12, "note": 1}}
   ```

   `paceMinPerKm` is null when the window saw no movement. `kmSoFar` is
   monotonically non-decreasing per trip. For untripped events (no active
   trip), `tripId` carries the fallback key (`deviceId` or `"untripped"`).

The Kafka message key is the tripId (falling back to deviceId/"untripped"),
matching the topic's keying in PRD §5.3.

## Design notes

**Stay detector = `KeyedProcessFunction`, not session windows.** A stay
boundary is a *spatial* predicate — "still within 150 m of the running
centroid" — while session windows can only cut on temporal gaps between
events. A slow continuous walk has no temporal gap (one giant session), and a
GPS-dense dwell followed immediately by walking has no gap either — the
session would swallow both. The custom operator keeps a cluster accumulator
(centroid sums, span, tripId) in `ValueState` and closes it on either trigger
from PRD §11.1: a fix outside the radius (break) or the watermark passing a
10-min event-time gap (trip ended / phone went quiet). Emission requires the
cluster to span ≥ 10 min.

**Late data (teaching note #4).** The app uploads in batches, so events
routinely arrive minutes out of order — watermarks earn their keep here.
Incoming fixes are buffered in `MapState<timestamp, events>` and only folded
into the cluster once the watermark (bounded out-of-orderness: 5 min) passes
them, in event-time order. A late batch within the bound therefore cannot
split a stay or truncate its end; events later than the bound are dropped by
this job (the graph replay path still sees them). The MiniCluster tests
deliver the tail of a dwell *after* the first walk-away fix and assert the
stay comes out whole, once, with the true end time.

**Deterministic stay identity.** `eventId =
uuid(sha256(tripId|startIso|endIso))` with version nibble `8`. Same dwell ⇒
same id, so replaying a trip through the topic (retro stays, §11.2) never
duplicates a stay in the graph — the golden id is pinned in
`EnvelopeSerdeGoldenTest`.

**keyBy = partition parallelism.** `wos.events.v1` has 6 partitions, so the
Kafka source can use at most 6 subtasks. After `keyBy(tripId ?? deviceId ??
"untripped")` all events of one trip flow through one subtask in order —
that per-key ordering is what the detector's buffer-and-fold relies on.
Parallelism beyond the number of *active trips* (usually 1!) buys nothing:
the 2-KPU MSF minimum is already generous for this workload.

**Savepoints (teaching note #5).** Every stateful operator has a stable
`uid`, so state survives job upgrades. `just live-down` stops the MSF app
gracefully (MSF takes a snapshot = savepoint first); `just live-up` restores
from the latest snapshot — km-so-far totals and half-open stay clusters
continue instead of reprocessing the whole topic. Don't rename the `uid`s
casually: that orphans state on restore.

## Configuration

Precedence: defaults < MSF runtime properties (group `wos.flink`) <
environment < CLI args. No secrets in code.

| CLI arg / MSF property | Env var | Default |
|---|---|---|
| `--bootstrap.servers` | `WOS_BOOTSTRAP_SERVERS` | `localhost:19092` (dev compose) |
| `--source.topic` | `WOS_SOURCE_TOPIC` | `wos.events.v1` |
| `--sink.topic` | `WOS_SINK_TOPIC` | `wos.derived.v1` |
| `--group.id` | `WOS_GROUP_ID` | `wos-flink` |
| `--sasl.username` | `WOS_SASL_USERNAME` | unset |
| `--sasl.password` | `WOS_SASL_PASSWORD` | unset |
| `--secret.arn` | `WOS_KAFKA_SECRET_ARN` | unset |

With SASL credentials set the clients speak `SASL_SSL`/`PLAIN` (Confluent
Cloud BASIC auth); without them, PLAINTEXT — which is exactly what the local
redpanda wants.

On MSF neither `sasl.*` value is in the property map: the `wos.flink` group
carries `secret.arn` (the WosBusStack Confluent secret) and the job fetches
`{username,password}` from Secrets Manager at startup under its execution
role — same runtime-resolution pattern as the λ services, so key rotation is
just a secret write plus a job restart. Explicit `sasl.*` values skip the
fetch; a secret still holding the `pending-confluent-api-key` placeholder
fails fast at startup instead of dying in Kafka auth.

## Local dev (`dev/docker-compose.yml`)

```sh
cd flink
./gradlew shadowJar
docker compose -f dev/docker-compose.yml up -d        # redpanda + flink, topics auto-created
docker compose -f dev/docker-compose.yml exec jobmanager \
  flink run -d /opt/wos/wos-stream-intelligence-all.jar --bootstrap.servers redpanda:9092
open http://localhost:8081                            # Flink dashboard
```

Feed it events (host side, broker at `localhost:19092`):

```sh
# the real thing: re-produce an archived trip onto the local bus
just replay --trip <id> --bootstrap localhost:19092   # see tools/src/replay.ts

# or by hand
echo '{"schema":1,"eventId":"…","type":"location","createdAt":"2026-06-03T18:31:44.006Z","tripId":"t1","meta":{"lat":37.7839,"lon":-122.4010}}' |
  docker compose -f dev/docker-compose.yml exec -T redpanda rpk topic produce wos.events.v1 -k t1

# watch the derived stream
docker compose -f dev/docker-compose.yml exec redpanda rpk topic consume wos.derived.v1
```

**Retro trips (PRD §11.2):** a trip imported after the fact gets its stays by
replaying it through the topic — either locally as above (then let the
graph-writer consume `wos.derived.v1`), or in prod: `just live-up`, `just
replay --trip <id>`, wait for the derived events to drain, `just live-down`.
Deterministic stay ids make this replay idempotent.

## MSF lifecycle & cost (PRD §11.2, §16.3)

CI (`.github/workflows/flink.yml`) uploads the shadow jar to
`s3://$WOS_ARTIFACTS_BUCKET/flink/wos-stream-intelligence-all.jar`; the MSF
application (default name `wos-stream-intelligence`, override with
`WOS_MSF_APP`) picks it up on the next start.

```sh
just live-up     # tools/bin/live-up.sh — start, restoring from latest snapshot
just live-down   # tools/bin/live-down.sh — graceful stop WITH savepoint
```

MSF bills $0.11/KPU-hr with a 2-KPU minimum ⇒ ~$5.30/day while live, $0
stopped. Both scripts default to `us-east-1`, honor `AWS_REGION`, and fail
with a friendly message when the aws CLI is missing or unconfigured.

## Tests

```sh
./gradlew test
```

MiniCluster harness (PRD §15 non-negotiables): the deliberately-late-batch
stay scenario, sub-10-min pause (no stay), two dwells → two stays with
haversine-checked centroids/durations, replay-identical stay ids, 60 s window
boundaries + monotonic km-so-far, and golden serde tests over byte-identical
copies of the real v0.1.0 fixtures (provenance:
`src/test/resources/fixtures/README.md`). Bounded sources with per-event
watermarks stand in for Kafka, so the suite runs headless — no Docker.
