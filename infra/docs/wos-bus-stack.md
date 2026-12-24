# WosBusStack

The AWS side of the Kafka bus: the Confluent credentials, the broker address, the dead-letter queue, and the archiver, which copies every event to S3. Source: [lib/bus-stack.ts](../lib/bus-stack.ts).

![Kafka credentials, the archive path and the failure path](../../docs/diagrams/stack-bus.svg)

The cluster is a Confluent Cloud Basic cluster in AWS `us-east-1`. CloudFormation does not manage it: create the cluster and its topics in the Confluent console, following [GETTING_STARTED](../../docs/GETTING_STARTED.md).

| Topic | Partitions | Written by | Read by |
| --- | --- | --- | --- |
| `wos.events.v1` | 6 | `/v1/produce`, `just replay` | archiver, graph-writer, Flink |
| `wos.derived.v1` | 3 | Flink | graph-writer |
| `wos.bot.jobs.v1` | 3 | graph-writer | responder |
| `wos.graphed.v1` | 6 | graph-writer: each record of `wos.events.v1` and `wos.derived.v1`, once stored; a `trip_delete` before its batch is written, and an edit or delete also when that write fails | live-publisher |

## Resources

| Logical name | Service | Purpose |
| --- | --- | --- |
| `ConfluentSecret` | Secrets Manager | `{username, password}`: the Confluent API key and secret. Created with placeholders; `just bootstrap-secrets` writes the real values. |
| `BootstrapParam` | SSM parameter `/wos/kafka/bootstrap` | The broker address, read back by every deploy |
| `EventsDlt` | SQS queue `wos-events-dlt` | Failed batches from every consumer, kept 14 days |
| `DltDepthAlarm` | CloudWatch | The queue holds one or more messages |
| `Archiver` | `KafkaConsumer` | Runs [services/archiver](../../services/archiver/) on `wos.events.v1`, group `wos-archiver` |

The archiver writes each event to the archive bucket and stamps `archivedAt` and `s3EventKey` on its ledger row.

## KafkaConsumer

[lib/kafka-consumer.ts](../lib/kafka-consumer.ts) builds the archiver, the graph-writer and the responder. [WosWebStack](wos-web-stack.md) wires the live-publisher the same way by hand. Each instance creates:

| Piece | Settings |
| --- | --- |
| Lambda | Node.js 26, 60 s and 512 MB by default. It uses the AWS SDK of the Lambda runtime unless `bundleAwsSdk` is set |
| One event-source mapping per topic | Batch size 100 by default, 2 s batching window, starts at the earliest retained record |
| `OffsetLagAlarm` | Lag above 1000 for 30 minutes. Emails through the `CostAlerts` topic |

### Authentication

The mapping logs in to Confluent with `BASIC_AUTH` (SASL/PLAIN over TLS) using `ConfluentSecret`. Lambda reads that secret with the function's own role, so the construct grants the function read access.

### Consumer groups

Lambda identifies a self-managed Kafka mapping by broker and consumer group, so two mappings cannot share a group. The first topic uses the base group id. Later topics append the second part of their name: `wos-graph-writer` and `wos-graph-writer-derived`.

### Ordering

Each partition delivers one batch at a time, in order. Six partitions on `wos.events.v1` allow six concurrent invocations per consumer.

### Failures

After retries run out, Lambda sends a record of the failed batch to `wos-events-dlt`. It holds the topic, partition and offsets. Read the events themselves from the topic, or from S3 if they were archived.

## Configuration

| Context key | Default | Effect |
| --- | --- | --- |
| `confluentBootstrap` | placeholder host | Broker address. Pass it on every deploy; see [infra/README.md](../README.md#configuration). |
| `kafkaMode` | `confluent` | `selfhost` throws at synth |

## Outputs

- `KafkaSecretArn`
- `DltQueueUrl`

Other stacks use the `kafkaSecret`, `dlq` and `bootstrapServers` properties, and [WosObservabilityStack](wos-observability-stack.md) reads `archiver` and `dltDepthAlarm`. The module also exports `servicesDir`, the path to the Lambda sources.

## Permissions

The archiver can write to the archive bucket and the ledger table, read `ConfluentSecret`, and send to `wos-events-dlt`.
