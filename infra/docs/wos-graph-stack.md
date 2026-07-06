# WosGraphStack — the graph-writer and its database connection

WosGraphStack is the CloudFormation stack (a bundle of AWS resources deployed as one unit by the AWS CDK) that turns the event stream into a graph. It runs the graph-writer — a Lambda function that consumes two Kafka topics and writes nodes and relationships into a graph database — and owns the connection material for that database. The database itself is not in this stack: by default it is Neo4j AuraDB, Neo4j's managed cloud service, reached over the public internet with credentials from Secrets Manager. An alternative mode provisions an Amazon Neptune Serverless cluster inside a VPC instead. The stack is defined in [infra/lib/graph-stack.ts](../lib/graph-stack.ts).

Which mode you get is a single deploy-time switch, `graphMode` (`aura` by default, `neptune` as the alternative), set in [infra/cdk.json](../cdk.json). Production runs `aura`.

## How it fits

![WosGraphStack graph-writer and database modes](../../docs/diagrams/stack-graph.svg)

Diagram index, sources, and editable Lucid versions: [docs/diagrams](../../docs/diagrams/README.md)

The graph-writer consumes two Kafka topics: `wos.events.v1` (every raw event the phone produces) and `wos.derived.v1` (events computed by the Flink job in [WosFlinkStack](wos-flink-stack.md), such as stays). For each record it writes graph structure through the shared graph client ([services/shared/src/graph.ts](../../services/shared/src/graph.ts) — the one place that speaks both database dialects), stamps `graphedAt` on the event's ledger row, and, for events whose text starts with `@bot` (the bot trigger, PRD §3.4), publishes a bot-job envelope to the third topic, `wos.bot.jobs.v1`. So this consumer is also a producer — which is why it holds Kafka producer credentials.

Inputs come from [WosCoreStack](wos-core-stack.md) (the ledger table) and [WosBusStack](wos-bus-stack.md) (Confluent secret, broker address, dead-letter queue). The MCP stack reuses this stack's database connection material to answer read queries against the same graph.

## Resources

Which resources exist depends on `graphMode`:

| Logical name | AWS service | When | What it is for |
| --- | --- | --- | --- |
| `AuraSecret` | Secrets Manager | `aura` (default) | JSON `{uri, username, password}` for the AuraDB instance. Seeded with a placeholder URI; real values written after provisioning AuraDB via [bootstrap/put-secrets.sh](../../bootstrap/put-secrets.sh). |
| `GraphVpc` | EC2 (VPC) | `neptune` | 2 availability zones, isolated subnets only, zero NAT gateways, with S3 and DynamoDB gateway endpoints. |
| `NeptuneSubnets`, `NeptuneSg` | Neptune subnet group + EC2 security group | `neptune` | Networking for the cluster; the security group admits TCP 8182 from inside the VPC only. |
| `NeptuneCluster`, `NeptuneInstance` | Neptune Serverless | `neptune` | Engine 1.3.2.1, scaling 1–4 NCUs (Neptune capacity units), IAM authentication on, storage encrypted, one `db.serverless` instance. |
| `GraphWriter` | Lambda + 2 event-source mappings + CloudWatch alarm | always | A `KafkaConsumer` instantiation (see [wos-bus-stack.md](wos-bus-stack.md)): handler [services/graph-writer/src/handler.ts](../../services/graph-writer/src/handler.ts), 1024 MB, topics `wos.events.v1` and `wos.derived.v1`. Placed inside the VPC only in neptune mode. |

In aura mode — the deployed configuration — **no VPC exists in this stack or anywhere else in the account**.

## IAM in plain English

The graph-writer function may: read and write the ledger table; read the Confluent secret and send to the `wos-events-dlt` queue (standard for every Kafka consumer — see [wos-bus-stack.md](wos-bus-stack.md)); and, depending on mode, read the AuraDB secret (`aura`) or reach Neptune with the `neptune-db:connect`, `neptune-db:ReadDataViaQuery`, and `neptune-db:WriteDataViaQuery` actions on resource `*` (`neptune`).

## Inputs and outputs

**Props** ([`GraphStackProps`](../lib/graph-stack.ts)): the shared `WosConfig` plus the `core` and `bus` stacks. Config fields read, from [infra/lib/config.ts](../lib/config.ts):

| Context key | Default | Used for |
| --- | --- | --- |
| `graphMode` | `aura` | Chooses between the AuraDB secret and the VPC + Neptune cluster. Any other value fails synth. |
| `confluentBootstrap` | placeholder until seeded (see [WosBusStack](wos-bus-stack.md)) | Passed to the graph-writer as `WOS_KAFKA_BROKERS`. |

**Graph-writer environment variables**: `WOS_GRAPH_MODE`, `WOS_LEDGER_TABLE`, `WOS_KAFKA_BROKERS`, `WOS_KAFKA_SECRET_ARN`, then either `WOS_GRAPH_SECRET_ARN` (aura) or `WOS_NEPTUNE_ENDPOINT` (`https://<cluster-endpoint>:8182`, neptune). The two `*_SECRET_ARN` variables carry ARNs, not values — the function resolves them at cold start via [services/shared/src/secrets.ts](../../services/shared/src/secrets.ts), so filling or rotating a secret needs no redeploy.

**Outputs**: CloudFormation output `GraphSecretArn` (aura mode). Class properties `graphSecret`, `vpc`, and `neptuneEndpoint`, consumed by the MCP, Bot, and Web stacks so their read-side Lambdas reach the same database.

## Why it is built this way

- **Why is there no VPC in the default mode?** AuraDB is an internet-facing managed service authenticated with credentials, so nothing forces the Lambda into a VPC — and staying out of one avoids NAT gateways (banned by the FinOps rules), paid interface endpoints, and the cold-start cost of attaching network interfaces. Because production runs `graphMode=aura`, the entire AWS account contains no VPC.
- **Why does neptune mode warn at synth?** Neptune must live in a VPC, and this VPC has isolated subnets with no internet path — so a consumer placed there cannot reach Confluent (public internet) or SSM without paid interface endpoints or public-subnet placement. The stack emits a synth-time warning ([infra/lib/graph-stack.ts](../lib/graph-stack.ts)) so a neptune deploy cannot miss the trade-off. This constraint is one more reason aura is the default.
- **Why two event-source mappings with two consumer groups?** Lambda identifies a self-managed-Kafka event-source mapping by (endpoints, consumer group) — not by topic — so a second mapping reusing `wos-graph-writer` would fail with `AlreadyExists`. The `wos.derived.v1` mapping therefore runs as `wos-graph-writer-derived`. Kafka tracks offsets per (group, topic) anyway, so behavior is identical; the full explanation lives with the `KafkaConsumer` construct in [wos-bus-stack.md](wos-bus-stack.md).
- **Why Neptune *Serverless* rather than a cheap burstable instance?** The T-family instance classes cannot use Neptune's DFE query engine statistics, so the serverless class (1–4 NCUs) is specified instead (code comment, PRD §5.1).
- **Why does event order survive parallel consumption?** The Lambda poller delivers one batch per partition at a time, so records within a partition reach the handler in order. Cross-partition and replayed events are handled by the writer itself: the device's `createdAt` is authoritative, and the splice logic keeps the graph's ordering chains correct for out-of-order arrivals ([services/graph-writer](../../services/graph-writer/)).
- **Why does a consumer hold producer credentials?** The bot-job hop is Kafka too — the graph-writer publishes to `wos.bot.jobs.v1` instead of invoking the responder directly, keeping Kafka the only path between services. It reuses the same Confluent secret the poller authenticates with.

## As deployed (July 2026)

Live in AWS account 458443189947, us-east-1, in aura mode: the `AuraSecret8ACB1054-…` secret holds real AuraDB credentials, both event-source mappings are enabled (batch size 100, groups `wos-graph-writer` and `wos-graph-writer-derived`), and no VPC exists in the account. The `wos.events.v1` path is exercised in production — the July 2026 smoke tests show `graphedAt` stamps on real ledger rows. The `wos.derived.v1` path and the bot-job path are integration-tested but not yet exercised in production: the Flink application has never been started there, and no `@bot` event has been produced, so the responder that consumes `wos.bot.jobs.v1` has never run.

## Build, test, deploy

- Tests (in-memory synthesis, no AWS credentials or Docker): `cd infra && npm test` — including the `graphMode=neptune` synth variant. Graph-writer behavior is tested in the [services/graph-writer](../../services/graph-writer/) workspace; its integration tests run Cypher against a Neo4j testcontainer (Docker) locally and in CI.
- Synthesize templates: `cd infra && npm run synth` (add `-c graphMode=neptune` to see the alternative).
- Deploy: never hand-run `cdk deploy`. First deploy and break-glass use `just bootstrap-*` (see [docs/GETTING_STARTED.md](../../docs/GETTING_STARTED.md)); after go-live, every change ships via CI on merge to `main`.
- Rebuild the graph from the archive at any time: `just replay` (re-produces archived events through this same writer).

## Where to look next

- [infra/lib/graph-stack.ts](../lib/graph-stack.ts) — the stack definition.
- [services/graph-writer](../../services/graph-writer/) — the handler, splice logic, and duplicate-delivery tests.
- [services/shared/src/graph.ts](../../services/shared/src/graph.ts) — the single graph-access layer both modes share.
- [wos-bus-stack.md](wos-bus-stack.md) — the `KafkaConsumer` construct this stack builds on; [wos-flink-stack.md](wos-flink-stack.md) — where `wos.derived.v1` comes from.
- [docs/PRD.md](../../docs/PRD.md) §5.1 (stack roster) and §6 (knowledge-graph design).
