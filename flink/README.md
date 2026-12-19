# Stream job

`wos-stream-intelligence` is a Java job on Apache Flink. It reads every captured event from the Kafka topic `wos.events.v1` and works out two things while a trip is running, which it writes to `wos.derived.v1`:

- **Stays:** places where the traveler spent 10 minutes or more.
- **Live stats:** distance, pace and event counts for each minute.

In production it runs on Amazon Managed Service for Apache Flink, started for a trip and stopped afterwards.

![How the job is shipped, what it reads and writes, and how it is started and stopped](../docs/diagrams/stack-flink.svg)

## Entry points

Execution starts at `main` in [StreamIntelligenceJob.java](src/main/java/dev/wanderingos/flink/StreamIntelligenceJob.java). All classes are in [src/main/java/dev/wanderingos/flink/](src/main/java/dev/wanderingos/flink).

| Step | Class | Does |
|---|---|---|
| 1 | `JobConfig` | Collects settings and fetches the Kafka credentials |
| 2 | `EnvelopeDeserializationSchema`, `Envelopes` | Parses each Kafka message into an `EventRecord`. Skips messages that are malformed or have no `createdAt`. |
| 3 | `StreamIntelligenceJob.watermarks` | Takes event time from `createdAt` and allows events to arrive up to 5 minutes out of order |
| 4 | `StreamIntelligenceJob.buildPipeline` | Groups events by trip and sends them to both operators |
| 5a | `StayPointDetector` | Finds stays |
| 5b | `LiveStatsFunction` | Computes stats per minute |
| 6 | Kafka sink in `main` | Writes to `wos.derived.v1`, keyed by trip |

Events without a trip are grouped by device id, then under `untripped`.

## Output

### Stays

A stay starts with one GPS fix and grows while new fixes land within 150 m of its average position. It ends when a fix lands farther away or 10 minutes pass without one, and is kept if it lasted at least 10 minutes. The constants are at the top of `StayPointDetector`.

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

### Live stats

One record per trip and minute. The [live-publisher](../services/live-publisher/README.md) merges it into the trip's `live.json`:

```json
{"schema": "live_stats.v1", "tripId": "A1B2C3D4-0000-4111-8222-333344445555",
 "windowEnd": "2026-06-03T18:01:00.000Z", "kmSoFar": 3.421, "paceMinPerKm": 11.31,
 "counts": {"location": 12, "note": 1}}
```

`counts` covers that minute only and `kmSoFar` the whole trip. `paceMinPerKm` is null in a minute without movement. Events without a trip produce no stats.

## Build and test

From the repo root:

```bash
flink/gradlew -p flink test         # no Docker or AWS needed
flink/gradlew -p flink shadowJar    # flink/build/libs/wos-stream-intelligence-all.jar
```

Gradle downloads JDK 17 if it is missing. The tests run an embedded Flink cluster with in-memory sources in place of Kafka.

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

Replay several trips oldest first. Within one run the job drops events more than 5 minutes older than the newest one it has seen, whichever trip they belong to. Stopping and starting the job resets this.

## Gotchas

- **Output lags by about 5 minutes.** The job waits that long for late events before it closes a minute or a stay. Later events are dropped here and still reach the archive and the graph.
- **The last stay of a trip can be missing.** It closes only when later events arrive. Until then it is held in the job's state, including across `live-down` and `live-up`.
- **Keep operator `uid`s stable.** Savepoints are matched to operators by `uid`, and renaming one loses its state.
- **Main code compiles to Java 11 bytecode.** Managed Flink runs Flink 1.20 on Java 11. Tests and the toolchain use Java 17.
- **Delivery is at least once.** Consumers of `wos.derived.v1` have to tolerate duplicates.
- **Failures raise no alarm.** Check the application's log group in CloudWatch, created as `MsfLogs` in `WosFlinkStack`.
