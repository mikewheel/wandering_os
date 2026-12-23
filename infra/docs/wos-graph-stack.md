# WosGraphStack

Runs the graph-writer, which consumes events from Kafka and writes them to the graph database, and holds the connection details for that database. Source: [lib/graph-stack.ts](../lib/graph-stack.ts).

![Two topics feeding the graph-writer, which writes to AuraDB](../../docs/diagrams/stack-graph.svg)

## Graph modes

| | `graphMode=aura` (default) | `graphMode=neptune` |
| --- | --- | --- |
| Database | Neo4j AuraDB, created in the Neo4j console | Neptune Serverless, 1 to 4 NCU, created here |
| Network | Public internet, no VPC | VPC with 2 AZs, isolated subnets, S3 and DynamoDB gateway endpoints |
| Credentials | `AuraSecret` | IAM authentication |
| Query language | Full Cypher | openCypher subset |

Both modes go through [services/shared/src/graph.ts](../../services/shared/src/graph.ts).

In Neptune mode, Lambdas in the isolated subnets cannot reach Confluent or SSM, so bot jobs do not work until interface endpoints are added. Synth prints a warning about this.

## Resources

| Logical name | Service | Mode |
| --- | --- | --- |
| `AuraSecret` | Secrets Manager, `{uri, username, password}`. Created with placeholders; `just bootstrap-secrets` fills it. | aura |
| `GraphVpc`, `NeptuneSubnets`, `NeptuneSg` | VPC, subnet group, and a security group admitting port 8182 from inside the VPC | neptune |
| `NeptuneCluster`, `NeptuneInstance` | Neptune engine 1.3.2.1, one `db.serverless` instance, encrypted | neptune |
| `GraphWriter` | [`KafkaConsumer`](wos-bus-stack.md#kafkaconsumer), 1024 MB | both |

## The graph-writer

[services/graph-writer](../../services/graph-writer/README.md) consumes two topics:

| Topic | Consumer group |
| --- | --- |
| `wos.events.v1` | `wos-graph-writer` |
| `wos.derived.v1` | `wos-graph-writer-derived` |

For each event it:

1. merges nodes and relationships into the graph;
2. publishes a job to `wos.bot.jobs.v1` if the text starts with `@bot`;
3. stamps `graphedAt` on the ledger row.

Location fixes that follow each other in a batch can share the first step, so that a drive's fixes, and those sent after a stretch without signal, are stored as fast as they arrive ([runs of location fixes](../../services/graph-writer/README.md#runs-of-location-fixes)).

After each batch it forwards every record it handled, unchanged, to `wos.graphed.v1` for the live-publisher. A `trip_delete` goes there first, before the batch touches the graph, so the live-publisher takes the deleted trip's page down while the graph is unreachable too. The edits and deletes of a batch that cannot be written go there as well, and the live-publisher applies them from the ledger. Both outputs use the Kafka producer credentials.

## Configuration

Context keys: `graphMode` and `confluentBootstrap`.

| Variable | Set in |
| --- | --- |
| `WOS_GRAPH_MODE`, `WOS_LEDGER_TABLE`, `WOS_KAFKA_BROKERS`, `WOS_KAFKA_SECRET_ARN` | both modes |
| `WOS_GRAPH_SECRET_ARN` | aura |
| `WOS_NEPTUNE_ENDPOINT` | neptune |

## Outputs

`GraphSecretArn`, in aura mode. The MCP, Bot, Web and CI stacks use the `graphSecret`, `vpc` and `neptuneEndpoint` properties. [WosObservabilityStack](wos-observability-stack.md) reads `writer`, the graph-writer and its lag alarm.

## Permissions

The graph-writer can read and write the ledger table, read `ConfluentSecret`, and send to `wos-events-dlt`. It can also read `AuraSecret` (aura), or connect, read and write with `neptune-db` actions (neptune).
