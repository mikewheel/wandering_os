# Flink stream job (wos-stream-intelligence)

This folder holds one Apache Flink job — a program that runs continuously over a stream of events and keeps state between them. It watches the live event feed coming from the phone and computes two things in real time: **stays** (places where the traveler stopped for 10 minutes or more, found by clustering GPS fixes) and **live stats** (per-minute distance, pace, and event counts for the active trip). It is Java, built with Gradle, and in production it runs on Amazon Managed Service for Apache Flink ("Managed Flink"), AWS's hosted Flink runtime.

## How it fits

The job sits in the middle of the event pipeline. It consumes every event from the Kafka topic `wos.events.v1` (a Kafka topic is a named, partitioned message log; Confluent Cloud hosts it in production) and produces derived records to the topic `wos.derived.v1`. Two downstream services consume that topic: the graph-writer (turns stays into nodes in the trip graph, consumer group `wos-graph-writer-derived`) and the live-publisher (merges stats into the public `live.json`, consumer group `wos-live-publisher-derived`). A consumer group is Kafka's bookmark for how far a given reader has gotten through a topic.

![Flink subsystem: topics, Managed Flink application, deploy path, and operator scripts](../docs/diagrams/stack-flink.svg)

Diagram index, sources, and editable Lucid versions: [docs/diagrams](../docs/diagrams/README.md)

Because Managed Flink bills for every second the application spends running, the application is deliberately **stopped by default** and started only while a trip is live. The application is deployed and integration-tested, but it has not yet been started for a real trip in production.

Interface at a glance:

| | |
|---|---|
| Consumes | `wos.events.v1` (6 partitions), consumer group `wos-flink`; committed offsets, falling back to earliest |
| Produces | `wos.derived.v1`, keyed by tripId (fallback: device id or `"untripped"`), at-least-once delivery |
| Runtime | Managed Flink application `wos-stream-intelligence`, Flink 1.20, defined by the CDK stack [infra/lib/flink-stack.ts](../infra/lib/flink-stack.ts) |
| Test | `cd flink && ./gradlew test` (no Docker, no AWS) |
| Build | `cd flink && ./gradlew shadowJar` |
| Run locally | `docker compose -f dev/docker-compose.yml up -d` (see below) |
| Run in prod | `just live-up` / `just live-down` |

## What it computes

**Stay detector** ([StayPointDetector.java](src/main/java/dev/wanderingos/flink/StayPointDetector.java)). Clusters incoming GPS fixes that stay within 150 m of a running centroid. When the cluster ends — a fix lands outside the radius, or event time advances past a 10-minute gap — and the cluster spans at least 10 minutes, the job emits one stay. A stay is a full canonical event envelope with `type: "stay"`:

```json
{"schema": 1, "eventId": "b7f23452-e1c5-8cc2-809e-63847eff98db", "type": "stay",
 "createdAt": "2026-06-03T18:00:00.000Z", "tzOffsetMin": null,
 "tripId": "A1B2C3D4-0000-4111-8222-333344445555", "streamSessionId": null, "text": null,
 "meta": {"lat": 37.7801234, "lon": -122.4101234,
          "start": "2026-06-03T18:00:00.000Z", "end": "2026-06-03T18:15:00.000Z",
          "durationMin": 15}}
```

The `eventId` is deterministic: a UUID derived from `sha256(tripId|startIso|endIso)` ([DeterministicIds.java](src/main/java/dev/wanderingos/flink/DeterministicIds.java)). The same dwell always produces the same id, so replaying a trip never duplicates a stay in the graph. This exact example id is pinned in [EnvelopeSerdeGoldenTest.java](src/test/java/dev/wanderingos/flink/EnvelopeSerdeGoldenTest.java).

**Live stats** ([LiveStatsFunction.java](src/main/java/dev/wanderingos/flink/LiveStatsFunction.java)). For every fixed, non-overlapping 60-second interval of event time (a "tumbling window"), per trip: event counts by type, kilometers walked (great-circle distance between consecutive fixes), pace, and a running distance total. Stats records are *not* envelopes — their `schema` field is the string `"live_stats.v1"`:

```json
{"schema": "live_stats.v1", "tripId": "A1B2C3D4-0000-4111-8222-333344445555",
 "windowEnd": "2026-06-03T18:01:00.000Z", "kmSoFar": 3.421, "paceMinPerKm": 11.31,
 "counts": {"location": 12, "note": 1}}
```

`paceMinPerKm` is null when the window saw no movement; `kmSoFar` never decreases within a trip. Windows whose key is not a real trip id (device-id or `"untripped"` fallback) advance state but emit no record, so they cannot pollute `live.json`.

Both record kinds share `wos.derived.v1`. Consumers tell them apart by `type == "stay"` versus `schema == "live_stats.v1"`.

## How to test it

```sh
cd flink && ./gradlew test
```

No Docker and no AWS needed: the suite runs on Flink's MiniCluster, an embedded Flink cluster inside the test JVM, with bounded in-memory sources standing in for Kafka. Gradle auto-provisions a JDK 17 if you do not have one. The scenarios: a deliberately late batch that must not split a stay, a sub-10-minute pause (no stay), two dwells producing two stays with checked centroids and durations, replay-identical stay ids, 60-second window boundaries with a monotonic distance total, and golden serialization tests over byte-identical copies of the real v0.1.0 app fixtures (provenance in [src/test/resources/fixtures/README.md](src/test/resources/fixtures/README.md)).

## How to run it locally

[dev/docker-compose.yml](dev/docker-compose.yml) starts Redpanda (a Kafka-compatible broker in one container) plus a Flink 1.20 jobmanager and taskmanager (Flink's coordinator and worker processes) on Java 11 — the same Flink line and JVM major version as Managed Flink. A one-shot container creates `wos.events.v1` (6 partitions) and `wos.derived.v1` (3 partitions) with production partition counts. It does **not** create `wos.bot.jobs.v1` or run any other pipeline service — this compose file is only the stream-job slice of the bus, not a full local stack.

```sh
cd flink
./gradlew shadowJar
docker compose -f dev/docker-compose.yml up -d
docker compose -f dev/docker-compose.yml exec jobmanager \
  flink run -d /opt/wos/wos-stream-intelligence-all.jar --bootstrap.servers redpanda:9092
open http://localhost:8081   # Flink dashboard
```

The compose file mounts `flink/build/libs` read-only at `/opt/wos` inside the jobmanager, so a rebuilt JAR is visible without restarting the containers. Host-side clients reach the broker at `localhost:19092`.

Feed it events:

```sh
# the real thing: re-produce an archived trip from S3 onto the local bus
# (reads the archive bucket, so it needs AWS credentials)
WOS_ARCHIVE_BUCKET=<archive-bucket> WOS_KAFKA_BROKERS=localhost:19092 \
  just replay --trip <id>

# or by hand
echo '{"schema":1,"eventId":"11111111-2222-4333-8444-555566667777","type":"location","createdAt":"2026-06-03T18:31:44.006Z","tripId":"t1","meta":{"lat":37.7839,"lon":-122.4010}}' |
  docker compose -f dev/docker-compose.yml exec -T redpanda rpk topic produce wos.events.v1 -k t1

# watch the derived stream
docker compose -f dev/docker-compose.yml exec redpanda rpk topic consume wos.derived.v1
```

**Retro trips:** a trip imported after the fact gets its stays by replaying it through the topic in production: `just live-up`, `just replay --trip <id>`, wait for the derived events to drain, `just live-down` — the graph-writer picks the stays up from `wos.derived.v1`. Deterministic stay ids make the replay idempotent. The local compose can run the same replay to inspect what the job would compute, but no consumer runs there, so stays produced locally never reach the graph.

## How it deploys and runs in production

**Shipping the JAR.** `./gradlew shadowJar` builds a single self-contained ("fat") JAR at `build/libs/wos-stream-intelligence-all.jar`. The [flink-ci workflow](../.github/workflows/flink-ci.yml) runs the tests on every pull request and push to main that touches `flink/`. Shipping is separate (since July 2026 merging deploys nothing): a manual dispatch of the [flink-deploy workflow](../.github/workflows/flink-deploy.yml) builds the JAR and uploads it to `s3://$WOS_ARTIFACTS_BUCKET/flink/wos-stream-intelligence-all.jar`. The Managed Flink application points at that exact S3 key and loads it fresh on every start, so a new JAR takes effect on the next `just live-up`. The first-ever deploy uses `just bootstrap-flink-jar`, because Managed Flink validates the S3 key the moment CloudFormation creates the application.

**Starting and stopping.** Managed Flink has two steady states: `READY` (defined but stopped, $0/day) and `RUNNING` (billing). Two scripts bracket each trip:

```sh
just live-up     # tools/bin/live-up.sh — start, restoring from the latest snapshot (if any)
just live-down   # tools/bin/live-down.sh — graceful stop WITH savepoint
```

A graceful stop makes Managed Flink take a snapshot (Flink's savepoint: a saved copy of all operator state) before stopping, and `live-up` restores from the latest one — distance totals and half-open stay clusters continue instead of reprocessing the whole topic. Both scripts default to region `us-east-1`, honor `AWS_REGION`, and take the application name from `WOS_MSF_APP` (default `wos-stream-intelligence`).

**Cost.** Managed Flink bills about $0.11 per KPU-hour (a KPU is Managed Flink's compute billing unit) with a 2-KPU minimum, roughly **$5.30/day while RUNNING**. Defining the application costs nothing; leaving it in `READY` costs nothing.

## Configuration

Precedence, lowest to highest ([JobConfig.java](src/main/java/dev/wanderingos/flink/JobConfig.java)): built-in defaults, then Managed Flink runtime properties (property group `wos.flink`), then environment variables, then CLI args. No secrets in the repo; tests use none.

| CLI arg / Managed Flink property | Env var | Default |
|---|---|---|
| `--bootstrap.servers` | `WOS_BOOTSTRAP_SERVERS` | `localhost:19092` (dev compose) |
| `--source.topic` | `WOS_SOURCE_TOPIC` | `wos.events.v1` |
| `--sink.topic` | `WOS_SINK_TOPIC` | `wos.derived.v1` |
| `--group.id` | `WOS_GROUP_ID` | `wos-flink` |
| `--sasl.username` | `WOS_SASL_USERNAME` | unset |
| `--sasl.password` | `WOS_SASL_PASSWORD` | unset |
| `--secret.arn` | `WOS_KAFKA_SECRET_ARN` | unset |

With SASL credentials set, all Kafka clients use SASL_SSL/PLAIN (Confluent Cloud API key auth); without them, plaintext — which is what the local Redpanda expects. The producer is always idempotent with `acks=all`. In production the property group carries no SASL values at all: [infra/lib/flink-stack.ts](../infra/lib/flink-stack.ts) sets `secret.arn` to the WosBusStack Confluent secret, and the job fetches `{"username","password"}` from AWS Secrets Manager at startup under its execution role (added July 2026, PR #44). Explicit `sasl.*` values — the local-dev path — win over the secret and skip the fetch. A secret that is not JSON, is missing a key, or still holds the deploy-time placeholder username fails the job at startup with an actionable message instead of a cryptic Kafka authentication error.

## Design notes

- **Java 17 source, Java 11 bytecode.** Managed Flink's Flink 1.20 runtime executes jobs on Amazon Corretto 11, so a Java-17 class file dies there with `UnsupportedClassVersionError`. The build uses a JDK 17 toolchain (auto-provisioned) but compiles main sources with `--release 11`; tests compile and run on full 17 ([build.gradle](build.gradle)).
- **Version pins.** Flink 1.20.5 (the newest 1.x line Managed Flink supports, and the 1.x LTS) and Kafka connector 3.4.0-1.20 (the 4.x/5.x connector lines target Flink 2.x only). Verified against the AWS docs on July 2, 2026.
- **Stay detection is a `KeyedProcessFunction`, not session windows.** A stay boundary is spatial ("still within 150 m of the running centroid"), not temporal. Session windows can only cut on time gaps, so a slow continuous walk would merge into one giant session and a dense dwell would never split from the walk after it.
- **Late data is buffered, then folded in order.** The phone uploads in batches, so events routinely arrive minutes out of order. Fixes are held in state until the watermark — Flink's moving marker of "event time has progressed this far" — passes them (bounded at 5 minutes), then applied in event-time order. A late batch within the bound cannot split a stay or truncate its end; events later than 5 minutes are dropped by this job only, and the graph replay path still sees them.
- **At-least-once, not exactly-once.** Deterministic stay ids plus idempotent downstream consumers make duplicates harmless, and Kafka transactions are heavy at this volume.
- **Every stateful operator has a stable `uid`.** Managed Flink matches savepoint state to operators by uid on restore; renaming a uid orphans that operator's state. Do not rename them casually.
- **Parallelism is capped by keying, and that is fine.** `keyBy(tripId)` routes all of one trip's events through one parallel operator instance in order — the ordering the detector's buffer-and-fold relies on. With usually one active trip, the 2-KPU minimum is already generous.

## Known issues

- **Kafka credentials for the deployed application — resolved in code July
  2026 ([PR #44](https://github.com/mikewheel/basic_event_producer_ios/pull/44)).**
  The `wos.flink` property group used to hold deploy-time placeholder SASL
  values (`set-after-confluent-signup`) that nothing ever replaced, so `just
  live-up` started — and billed for — a job that could not authenticate to
  Confluent Cloud. Now the property group carries `secret.arn` instead, the
  job fetches the credentials from the Confluent secret in Secrets Manager at
  startup (see Configuration above), and
  [tools/bin/live-up.sh](../tools/bin/live-up.sh) preflights both placeholder
  generations before starting anything: placeholder SASL properties on the
  deployed application, and a bus secret still holding
  `pending-confluent-api-key` (fix: `just bootstrap-secrets`).

  The fix is merged but reaches the live account only when the manual deploy
  workflows are dispatched: `backend-deploy` replaces the property map with
  `secret.arn`, and `flink-deploy` uploads the JAR that reads it (merging to
  main runs CI only). As surveyed on July 6, 2026 the deployed application
  still held the placeholder SASL properties, and it keeps them until those
  deploys are dispatched. To check which state the deployed application is in:

  ```sh
  aws kinesisanalyticsv2 describe-application \
    --application-name wos-stream-intelligence --region us-east-1 \
    --query 'ApplicationDetail.ApplicationConfigurationDescription.EnvironmentPropertyDescriptions'
  ```

  `secret.arn` in the output means the fix is deployed; `set-after-confluent-signup`
  means it is not, and `live-up` will refuse to start until it is.

## Where to look next

- [docs/PRD.md](../docs/PRD.md) §11 — the work-block spec for this job; §16.3 for the cost model.
- [StreamIntelligenceJob.java](src/main/java/dev/wanderingos/flink/StreamIntelligenceJob.java) — the job wiring: source, watermarks, the two operators, sink.
- [services/shared](../services/shared) — the canonical event contract and the v0.1.0 fixtures the golden tests copy.
- [docs/GETTING_STARTED.md](../docs/GETTING_STARTED.md) — first-deploy order, including `just bootstrap-flink-jar`.
