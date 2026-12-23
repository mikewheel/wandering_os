# Stream job

`wos-stream-intelligence` is a Java job on Apache Flink. It reads every captured event from the Kafka topic `wos.events.v1` and works out two things while a trip is running, which it writes to `wos.derived.v1`:

- **Stays:** places where the traveler spent 10 minutes or more.
- **Live stats:** distance, pace and event counts for each minute.

In production it runs on Amazon Managed Service for Apache Flink, started for a trip and stopped afterwards.

![How the job is shipped, what it reads and writes, and how it is started and stopped](../docs/diagrams/stack-flink.svg)

## Entry points

Execution starts at `main` in [StreamIntelligenceJob.java](src/main/java/dev/wanderingos/flink/StreamIntelligenceJob.java), which builds the job graph with `wire` and runs it. All classes are in [src/main/java/dev/wanderingos/flink/](src/main/java/dev/wanderingos/flink).

| Step | Class | Does |
|---|---|---|
| 1 | `JobConfig` | Collects settings and fetches the Kafka credentials |
| 2 | `EnvelopeDeserializationSchema`, `Envelopes` | Parses each Kafka message into an `EventRecord`. Skips messages that are malformed or have no `createdAt`. |
| 3 | `StreamIntelligenceJob.buildPipeline` | Groups events by trip and sends them to both operators |
| 4 | `TripTimeline` | Puts a trip's events into capture order. Each operator has its own. |
| 5a | `StayPointDetector`, `StayCluster` | Finds stays |
| 5b | `LiveStatsFunction` | Computes stats per minute |
| 6 | Kafka sink in `StreamIntelligenceJob.wire` | Writes to `wos.derived.v1`, keyed by trip |

Both operators leave out:

- `event_edit` and `event_delete`, which describe other events, so stays and statistics keep the times and places the events were captured with
- `trip_delete`, which describes the whole trip and is often sent days after it. Its capture time would move the trip's clocks (see [Order and lateness](#order-and-lateness)) past the events still waiting and release them at once, so that earlier minutes the phone uploads afterwards would be dropped as late.
- events with neither a trip nor a device id, which Kafka delivers in a different order on every run

Other events without a trip are grouped by device id. They can form stays and produce no stats.

A deleted trip's events that arrive later still pass through both operators. The graph-writer ignores the stays the operators emit for the deleted trip, the live-publisher writes nothing for it, and the trip's operator state stays, as the state of every trip does.

## Output

### Stays

A stay is at least 10 minutes within 150 m. It starts with one GPS fix and grows while new fixes land within 150 m of its average position. These events close it:

| Event | End of the stay |
|---|---|
| A fix farther than 150 m away | The estimated departure, or the last fix if there is no estimate |
| `trip_pause` or `trip_end` | The last fix. A marker with coordinates counts as a fix first. |
| A fix after more than 10 minutes in which the phone was not recording | The last fix |

A stay stays open until one of them arrives, however long that takes.

Stays are ordinary events, and the [graph-writer](../services/graph-writer/README.md) adds them to the trip graph:

```json
{"schema": 1, "eventId": "b7f23452-e1c5-8cc2-809e-63847eff98db", "type": "stay",
 "createdAt": "2026-06-03T18:00:00.000Z", "tzOffsetMin": null,
 "tripId": "A1B2C3D4-0000-4111-8222-333344445555", "streamSessionId": null, "text": null,
 "meta": {"lat": 37.7801234, "lon": -122.4101234,
          "start": "2026-06-03T18:00:00.000Z", "end": "2026-06-03T18:15:00.000Z",
          "durationMin": 15}}
```

`eventId` is a hash of the trip, start and end, so the same stay always has the same id and consumers can drop repeats.

The job computes stays from every event with coordinates, including events the owner deletes later. The graph-writer and the publishers apply deletes after the job: a stay is removed when an event with coordinates captured between its `start` and `end` is deleted, whether the delete arrives before or after the stay. [shared](../services/shared/README.md#stays-and-deleted-location-points) has the rule.

#### Silence

The app sends a fix when the phone moves and nothing while it rests. What a gap between two fixes means depends on whether a location stream was running, which `streamSessionId` shows:

| Before the gap | After the gap | Meaning |
|---|---|---|
| Stream A | Stream A | The traveler rested at the first fix and left in time to walk to the second at 1 m/s |
| Stream A | A photo or note within 150 m | The traveler stayed |
| Stream A | A photo or note farther away | Unknown. The stay ends at the last fix. |
| Stream A or none | A new stream | Not recording, if the gap is over 10 minutes |
| No stream yet | A photo or note | Not recording, if the gap is over 10 minutes |

For example, one fix on arrival and the next an hour later and 300 m away give a stay of 55 minutes.

Each full minute at rest weighs as much as one fix in the average position. The center of the stay then lies at the resting place, even when most fixes come from the walk toward it.

### Live stats

One record per trip and minute. The [live-publisher](../services/live-publisher/README.md) merges it into the trip's `live.json`:

```json
{"schema": "live_stats.v1", "tripId": "A1B2C3D4-0000-4111-8222-333344445555",
 "windowEnd": "2026-06-03T18:01:00.000Z", "kmSoFar": 3.421, "paceMinPerKm": 11.31,
 "counts": {"location": 12, "note": 1}}
```

`counts` covers that minute only and `kmSoFar` the whole trip. `paceMinPerKm` is null in a minute without movement. Events without a trip produce no stats.

## Design

### Order and lateness

Events reach Kafka out of order, because the app uploads fixes in batches and sends a backlog after being offline. `TripTimeline` holds each event until newer events of the same trip show that 5 minutes have passed since it arrived, on two clocks:

| Clock | Field | Purpose |
|---|---|---|
| Capture time | `createdAt` | Covers normal batches |
| Receipt time | `receivedAt` | Covers a backlog, which carries hours of capture time in a few seconds |

- An event that arrives after later ones have been released is dropped here. It still reaches the archive and the graph.
- A repeated event is dropped.
- `trip_end` releases everything before it at once, because nothing follows to move the clocks.

### Same events, same output

- The clocks come from a trip's own events and are kept in keyed state. Other trips, replay speed and wall-clock time have no effect. The job uses no Flink watermarks or timers.
- Ids, times and positions are computed from events in capture order, so duplicates and reordering within 5 minutes change nothing.
- `just replay` marks its events with the Kafka header `wos-replay`. They get their own state, so a replay emits the same stays again and leaves a trip in progress undisturbed. A second replay of a trip starts over.

### State

State is kept per trip and never expires. It holds the events still waiting, the open stay and the running totals. A finished trip takes less than 1 KB.

A snapshot is matched to operators by `uid`. Change an operator's `uid` in `buildPipeline` when the shape of its state changes. The next start then restores everything else, including the Kafka read positions, and that operator begins empty. Deploy such a change between trips, because an open stay is lost.

## Build and test

From the repo root:

```bash
flink/gradlew -p flink test         # no Docker or AWS needed
flink/gradlew -p flink shadowJar    # flink/build/libs/wos-stream-intelligence-all.jar
```

[flink-ci.yml](../.github/workflows/flink-ci.yml) runs both, as `./gradlew test shadowJar`, for pull requests and pushes to `main` that touch `flink/`.

The job builds against Flink 2.3.0 for Java 17, the versions the Managed Flink runtime `FLINK-2_3` runs. Gradle downloads JDK 17 if it is missing. The tests run an embedded Flink cluster with in-memory sources in place of Kafka.

| Test | Covers |
|---|---|
| `StayRulesTest` | What opens, extends and closes a stay |
| `ReplayTest` | Live runs and replays of the same events give the same output |
| `StayPointDetectorTest`, `LiveStatsTest` | Each operator alone |
| `PipelineTest` | Both operators together |
| `JobWiringTest` | The job `main` runs, built without a broker: the Kafka source and sink on the configured topics, both operators between them, the operator ids snapshots are matched by, and no checkpoint interval. Separately, the record serializer `wire` gives the sink: the trip as key and the JSON as value of each record |
| `RuntimeVersionTest` | The Managed Flink runtime in [infra/lib/flink-stack.ts](../infra/lib/flink-stack.ts) runs the Flink version the job builds against. A synth test in `infra` checks the same pair when the stack changes |

To run the job against a local Kafka, see [dev/README.md](dev/README.md).

## Configuration

Later sources win: defaults, the Managed Flink property group `wos.flink`, environment variables, command-line arguments.

| Argument or property | Environment variable | Default |
|---|---|---|
| `bootstrap.servers` | `WOS_BOOTSTRAP_SERVERS` | `localhost:19092` |
| `source.topic` | `WOS_SOURCE_TOPIC` | `wos.events.v1` |
| `sink.topic` | `WOS_SINK_TOPIC` | `wos.derived.v1` |
| `group.id` | `WOS_GROUP_ID` | `wos-flink` |
| `sasl.username` | `WOS_SASL_USERNAME` | |
| `sasl.password` | `WOS_SASL_PASSWORD` | |
| `secret.arn` | `WOS_KAFKA_SECRET_ARN` | |

On the command line, write them as `--bootstrap.servers <host:port>`.

- With a username and password, the job connects over SASL_SSL, as Confluent Cloud requires. Without them it connects in plain text.
- With `secret.arn` and no username, the job reads `{"username", "password"}` from AWS Secrets Manager at startup. Production works this way. The job stops with an explanation if the secret is incomplete or still holds its placeholder.

[infra/lib/flink-stack.ts](../infra/lib/flink-stack.ts) sets the production values.

## Run in production

```bash
just live-up      # start from the latest savepoint
just live-down    # take a savepoint and stop
```

The **Live mode** switch in the app's Settings does the same. The job costs about $5.30 a day while it runs and nothing while stopped. It runs until you stop it.

Both scripts use the AWS region `us-east-1` unless `AWS_REGION` is set, and the application name in `WOS_MSF_APP` (default `wos-stream-intelligence`).

### Deploy

Stop the job, then:

```bash
gh workflow run flink-deploy.yml --ref main
```

[flink-deploy.yml](../.github/workflows/flink-deploy.yml) builds the JAR, uploads it to S3 and updates the application to use it. The next start runs the new code. The workflow fails if the job is running, and uploading a JAR by hand has no effect until the application is updated.

### Stays for imported trips

A trip imported after the fact gets stays when its events are replayed through the running job:

```bash
just live-up
just replay --trip <id>     # settings: tools/README.md
just live-down              # after the stays appear on wos.derived.v1
```

Trips can be replayed in any order. Replay whole trips: with `--since`, a stay that contains the starting time comes out shorter and under another id.

## Gotchas

- **Output lags by 5 to 7 minutes**, and moves only when the trip has new events.
- **The last stay of a trip needs a `trip_end`.** Until then it is held in the job's state, including across `live-down` and `live-up`.
- **An offline phone looks like a resting one.** If its fixes arrive after the 5 minutes, the job may have reported a stay for that time.
- **Keep the stream keyed straight from the source.** A step in between with another parallelism would shuffle a trip's events.
- **The cluster sets the checkpoint interval.** Managed Flink checkpoints every 60 seconds under the default checkpoint configuration that [flink-stack.ts](../infra/lib/flink-stack.ts) selects. On Flink 2.2 and later it fails a job that sets the interval in code. The local stack sets it in [dev/docker-compose.yml](dev/docker-compose.yml).
- **Delivery is at least once.** Consumers of `wos.derived.v1` have to tolerate duplicates.
- **Failures raise no alarm.** Check the application's log group in CloudWatch, created as `MsfLogs` in `WosFlinkStack`.
