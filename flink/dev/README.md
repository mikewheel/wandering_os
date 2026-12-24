# Local stream stack

[docker-compose.yml](docker-compose.yml) runs the stream job against a local Kafka. It needs Docker and no AWS account.

| Service | Address | Purpose |
|---|---|---|
| `redpanda` | `localhost:19092`, or `redpanda:9092` between containers | Kafka-compatible broker, no login |
| `topics` | | Creates `wos.events.v1` (6 partitions) and `wos.derived.v1` (3), then exits |
| `jobmanager` | [localhost:8081](http://localhost:8081) | Flink dashboard and job submission |
| `taskmanager` | | Runs the job |

## Run the job

From the repo root:

```bash
flink/gradlew -p flink shadowJar
cd flink/dev
docker compose up -d
docker compose exec jobmanager flink run -d \
  /opt/wos/wos-stream-intelligence-all.jar --bootstrap.servers redpanda:9092
```

`flink/build/libs` is mounted at `/opt/wos`. To try a code change, rebuild the JAR, cancel the job in the dashboard and run the last command again.

Both Flink services set a checkpoint interval of 60 seconds in `FLINK_PROPERTIES`, the interval Managed Flink uses. The job sets none of its own.

## Send events

This sends a 12-minute stop and the end of the trip:

```bash
{
  for m in 00 01 02 03 04 05 06 07 08 09 10 11 12; do
    echo "t1 {\"schema\":1,\"eventId\":\"fix-$m\",\"type\":\"location\",\"createdAt\":\"2026-06-03T18:$m:00.000Z\",\"tripId\":\"t1\",\"meta\":{\"lat\":37.7839,\"lon\":-122.4010}}"
  done
  echo 't1 {"schema":1,"eventId":"end","type":"trip_end","createdAt":"2026-06-03T18:20:00.000Z","tripId":"t1","meta":{}}'
} | docker compose exec -T redpanda rpk topic produce wos.events.v1 -f '%k %v\n'
```

Read the results:

```bash
docker compose exec redpanda rpk topic consume wos.derived.v1 -f '%k %v\n'
```

Within a few seconds, one `stay` with `durationMin` 12 and 14 `live_stats.v1` records appear.

To send the events again, replace `t1` with a new trip id. The job drops events it has already seen.

### Send a real trip

This reads the S3 archive, so it needs AWS credentials. From the repo root:

```bash
WOS_ARCHIVE_BUCKET=<archive-bucket> WOS_LEDGER_TABLE=<ledger-table> \
  WOS_KAFKA_BROKERS=localhost:19092 WOS_KAFKA_API_KEY= WOS_KAFKA_API_SECRET= \
  just replay --trip <id>
```

- [tools/README.md](../../tools/README.md#credentials-and-environment) says where to find the bucket and the table.
- The local broker has no sign-in, so the Kafka key and its secret must be unset. The command empties both, in case the shell has them.
- The run also writes to that ledger: it records every archived `trip_delete` and the archived edits and deletes of the trip.

Results stay in the local `wos.derived.v1`. Nothing here writes to the graph or the website.

## Stop

```bash
docker compose down -v
```
