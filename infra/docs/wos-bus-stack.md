# WosBusStack — the event-bus attachment: Kafka credentials, dead-letter queue, and the archiver

WosBusStack is the CloudFormation stack (a bundle of AWS resources deployed as one unit by the AWS CDK) that connects Wandering OS to its event bus. The bus is Apache Kafka — a durable, ordered message log where producers append records to named topics and independent consumer groups read them at their own pace — hosted by Confluent Cloud, a managed Kafka provider outside AWS. This stack owns the Confluent credentials, the broker-address parameter, the queue where undeliverable messages land, and the first consumer on the bus: the archiver, a Lambda function that copies every event into the permanent S3 archive. The stack is defined in [infra/lib/bus-stack.ts](../lib/bus-stack.ts).

Two things a newcomer should not assume: no Kafka brokers run in AWS (the cluster is Confluent SaaS, and Confluent happens to host it on Google Cloud), and the topics themselves — `wos.events.v1` (6 partitions), `wos.derived.v1`, `wos.bot.jobs.v1` — are created by hand in the Confluent console at signup, not by this stack. CloudFormation manages only the AWS side of the connection.

## How it fits

![WosBusStack resources and the archiver path](../../docs/diagrams/stack-bus.svg)

Diagram index, sources, and editable Lucid versions: [docs/diagrams](../../docs/diagrams/README.md)

Everything the phone captures is published to the Kafka topic `wos.events.v1` (by the produce Lambda in [WosApiStack](wos-api-stack.md)) and fans out from there; Kafka is the only path between ingest and consumers. Every other stack that touches Kafka — API, Graph, Flink, Bot, Web — receives this stack as a prop and reuses what it needs of three things: the Confluent credentials secret, the dead-letter queue, and the broker address list. The stack also exports `servicesDir`, the path constant other stacks use to locate Lambda handler sources under [services/](../../services/).

At runtime this stack consumes one thing — the topic `wos.events.v1`, via the archiver — and produces two: a JSON object per event in the archive bucket (`events/YYYY/MM/DD/<eventId>/event.json`) and an `archivedAt`/`s3EventKey` stamp on that event's row in the ledger table. Bucket and table both belong to [WosCoreStack](wos-core-stack.md). The archive is the system of record: the graph database can always be rebuilt from it with `just replay`.

## Resources

| Logical name | AWS service | What it is for |
| --- | --- | --- |
| `ConfluentSecret` | Secrets Manager | JSON `{username, password}` — the Confluent API key and API secret. Created with a placeholder username (`pending-confluent-api-key`); the real values are written after Confluent signup by [bootstrap/put-secrets.sh](../../bootstrap/put-secrets.sh). |
| `EventsDlt` | SQS | Queue `wos-events-dlt`, 14-day retention, TLS-only. The dead-letter destination for every Kafka consumer in the platform (see decisions below for why it is SQS and not a Kafka topic). |
| `DltDepthAlarm` | CloudWatch | Fires when the queue holds 1 or more messages — any poison message needs manual triage. |
| `BootstrapParam` | SSM Parameter Store | `/wos/kafka/bootstrap`: the Confluent broker address. The durable home that every later deploy re-reads (see decisions). |
| `Archiver` | Lambda + event-source mapping + CloudWatch alarm | A `KafkaConsumer` instantiation (below): handler [services/archiver/src/handler.ts](../../services/archiver/src/handler.ts), topic `wos.events.v1`, consumer group `wos-archiver`. |

## The KafkaConsumer building block

[infra/lib/kafka-consumer.ts](../lib/kafka-consumer.ts) is the construct every Kafka-consuming Lambda in the platform is built from — the archiver here, the graph-writer in [WosGraphStack](wos-graph-stack.md), the live-publisher in WosWebStack, and the responder in WosBotStack. Each instantiation creates:

- **One Node.js 22 Lambda function** (bundled with the kafkajs client library; defaults: 60 s timeout, 512 MB).
- **One event-source mapping per topic.** An event-source mapping is a poller the Lambda service runs on your behalf: it reads batches from the source and invokes the function with them. Confluent is configured as a *self-managed* Kafka source — to Lambda it is an ordinary external Kafka endpoint. Each mapping uses batch size 100 (default), a 2-second maximum batching window, and starting position `TRIM_HORIZON` (a brand-new mapping begins at the earliest record still retained on the topic).
- **One CloudWatch alarm** on the function's `OffsetLag` metric (how far the consumer group has fallen behind the topic), firing when the maximum stays above 1000 for six 5-minute periods.

**How the mappings authenticate to Confluent.** Each mapping declares `sourceAccessConfigurations: [{ type: 'BASIC_AUTH', uri: <secret ARN> }]`, pointing at this stack's `ConfluentSecret`. `BASIC_AUTH` means Lambda's poller logs into Kafka with SASL/PLAIN over TLS (username-and-password authentication inside an encrypted connection) using the secret's `username` and `password` keys — the Confluent API key and API secret. The poller reads that secret using the *function's own execution role*, which is why the construct grants every consumer function read access to the secret. Producer-side code (the produce Lambda, the graph-writer's bot-job publisher) reuses the same secret for its kafkajs SASL configuration, resolved at cold start from the `WOS_KAFKA_SECRET_ARN` environment variable by [services/shared/src/secrets.ts](../../services/shared/src/secrets.ts).

**One consumer group per mapping.** Lambda identifies a self-managed-Kafka mapping by the pair (endpoints, consumer group) — the topic is not part of the identity — so creating a second mapping that reuses a group fails with `AlreadyExists`. Consumers that read several topics therefore get a per-topic group suffix: the first topic uses the base group id, later topics get `<groupId>-<second dot-segment of the topic>` (for example `wos-graph-writer-derived` for `wos.derived.v1`). Kafka tracks offsets per (group, topic) anyway, so splitting the groups changes nothing semantically.

**The failure path.** After retries are exhausted, the mapping sends a record describing the failed batch (topic, partition, offset range — metadata, not the payloads) to `wos-events-dlt`. That delivery also happens under the function's execution role, so the construct grants `sqs:SendMessage` explicitly. For triage, the failed payloads themselves are re-read from the topic (within its retention window) or, once archived, from S3.

**Ordering and parallelism.** The poller delivers one batch per partition at a time, so partition count (6 on `wos.events.v1`) equals maximum parallelism, and records within a partition arrive at the handler in order.

## IAM in plain English

The only role in this stack is the archiver function's. It may: write objects to the archive bucket; write items to the ledger table; read the Confluent secret; and send messages to the `wos-events-dlt` queue. The last two come with every `KafkaConsumer` (see above).

## Inputs and outputs

**Props** ([`BusStackProps`](../lib/bus-stack.ts)): the shared `WosConfig` plus the `core` stack (archive bucket, ledger table). The config fields this stack reads, from [infra/lib/config.ts](../lib/config.ts):

| Context key | Default | Used for |
| --- | --- | --- |
| `kafkaMode` | `confluent` | The only implemented mode. `selfhost` is specced in the PRD but throws "not implemented yet" at synth. |
| `confluentBootstrap` | `pending-signup.confluent.cloud:9092` (placeholder) | The broker address. Seeded once with `--confluent-bootstrap` at the first backend deploy; every later deploy re-reads it from SSM `/wos/kafka/bootstrap` and passes it back as CDK context, so a partial deploy can never revert it to the placeholder. |

**Archiver environment variables**: `WOS_ARCHIVE_BUCKET`, `WOS_LEDGER_TABLE`.

**Outputs**: CloudFormation outputs `KafkaSecretArn` and `DltQueueUrl`. Class properties consumed by the API, Graph, Flink, Bot, and Web stacks: `kafkaSecret`, `dlq`, `bootstrapServers`. Module export: the `servicesDir` path constant.

## Why it is built this way

- **Why is the dead-letter queue SQS and not a Kafka topic?** Lambda's Kafka event-source mappings can only send failures to SQS, SNS, or S3 — never to another Kafka topic. `wos.events.dlt` still exists as a name in the topic contract ([services/shared/src/kafka.ts](../../services/shared/src/kafka.ts)), but the operational resource behind it is the `wos-events-dlt` queue.
- **Why does the secret start with a placeholder?** So the real Confluent key never appears in a CloudFormation template or in git. The stack creates the container; [bootstrap/put-secrets.sh](../../bootstrap/put-secrets.sh) writes the real value after signup. Because services resolve the secret at cold start rather than at deploy time, rotating the key is likewise a plain secret write — no redeploy.
- **Why does the broker address live in SSM at all?** CDK context is not persisted server-side. Before `/wos/kafka/bootstrap` existed, any deploy that forgot the `-c confluentBootstrap=...` flag silently reset every consumer to the signup placeholder. Now both deploy paths (CI and the bootstrap scripts) re-read the parameter and pass it back on every run.
- **Why does the depth alarm fire at a single message?** The queue should always be empty; one message means a poison event that no retry will fix, and a human has to look. Like the offset-lag and API alarms, it has no notification action wired — alarms here are state you check, and only the cost controls in [WosCoreStack](wos-core-stack.md) are meant to reach a human unprompted.
- **Why doesn't CDK create the Kafka topics?** They are Confluent resources, not AWS resources — CloudFormation cannot manage them. They are created once in the Confluent console at signup.

## As deployed (July 2026)

Live in AWS account 458443189947, us-east-1. The broker is `pkc-619z3.us-east1.gcp.confluent.cloud:9092` — a Confluent Cloud cluster that Confluent hosts on Google Cloud, which is fine: Lambdas reach it over the public internet with SASL authentication, and avoiding Amazon MSK (and any VPC plumbing) is a deliberate FinOps rule. The secret (`ConfluentSecret953741A5-…`) holds real credentials, the archiver's mapping is enabled under group `wos-archiver`, `wos-events-dlt` held 0 messages at the July 2026 survey, and the archive bucket contains real objects under `events/2026/07/05/…` from the smoke tests that verified the pipeline end to end.

## Build, test, deploy

- Tests (in-memory synthesis, no AWS credentials or Docker): `cd infra && npm test`. The synth tests assert this stack's dead-letter alarm and event-source-mapping wiring, plus the repo-wide tag and no-MSK rules ([infra/test/synth.test.ts](../test/synth.test.ts)).
- Synthesize templates: `cd infra && npm run synth`.
- Deploy: never hand-run `cdk deploy`. First deploy and break-glass use `just bootstrap-*` (see [docs/GETTING_STARTED.md](../../docs/GETTING_STARTED.md)); after go-live, every change ships via CI on merge to `main`.

## Where to look next

- [infra/lib/bus-stack.ts](../lib/bus-stack.ts) and [infra/lib/kafka-consumer.ts](../lib/kafka-consumer.ts) — the stack and the construct.
- [services/archiver](../../services/archiver/) — what the archiver actually writes, and its duplicate-delivery test.
- [services/shared/src/kafka.ts](../../services/shared/src/kafka.ts) — the topic-name contract and batch decoding shared by every consumer.
- [wos-api-stack.md](wos-api-stack.md) — the producer side of the bus; [wos-graph-stack.md](wos-graph-stack.md) — the multi-topic consumer.
- [docs/PRD.md](../../docs/PRD.md) §5 (event bus design) and §16 (FinOps rules).
