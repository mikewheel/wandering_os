# WosFlinkStack — the stream-processing job, defined but stopped

WosFlinkStack is the CloudFormation stack (a bundle of AWS resources deployed as one unit by the AWS CDK) that defines `wos-stream-intelligence`, a stream-processing job hosted on Amazon Managed Service for Apache Flink ("Managed Flink"). Apache Flink is a framework for continuous computation over event streams; this job reads raw events from the Kafka topic `wos.events.v1`, derives higher-level events from them — for example stays, sustained visits inferred from a run of location points — and writes the results to `wos.derived.v1`. The stack defines the application, its IAM execution role, and its logging, but deliberately never starts it: running the job is a manual, per-trip operation. The stack is defined in [infra/lib/flink-stack.ts](../lib/flink-stack.ts).

## How it fits

![WosFlinkStack application, code, and topics](../../docs/diagrams/stack-flink.svg)

Diagram index, sources, and editable Lucid versions: [docs/diagrams](../../docs/diagrams/README.md)

While running, the application consumes `wos.events.v1` as Kafka consumer group `wos-flink` and produces to `wos.derived.v1`, which the graph-writer ([wos-graph-stack.md](wos-graph-stack.md)) and the live-publisher (WosWebStack) consume. The job code is Java 17 in [flink/](../../flink/), built with Gradle into a single self-contained JAR (all dependencies bundled); the `flink` CI workflow ([.github/workflows/flink.yml](../../.github/workflows/flink.yml)) uploads it to the artifacts bucket (owned by [WosCoreStack](wos-core-stack.md)) at `flink/wos-stream-intelligence-all.jar`. Managed Flink loads the JAR when the application starts, so a newly uploaded build takes effect on the next start, not immediately.

Start and stop are one command each: `just live-up` starts the application (restoring state from the latest snapshot when one exists) and `just live-down` stops it with a savepoint — a consistent snapshot of the job's internal state, so a later start resumes instead of reprocessing the topic. Both are thin wrappers over the `aws kinesisanalyticsv2` CLI ([tools/bin/live-up.sh](../../tools/bin/live-up.sh), [tools/bin/live-down.sh](../../tools/bin/live-down.sh)).

## Resources

| Logical name | AWS service | What it is for |
| --- | --- | --- |
| `MsfExecutionRole` | IAM (role) | The role Managed Flink assumes (`kinesisanalytics.amazonaws.com`) to fetch the JAR and write logs. |
| `MsfLogs` + `MsfStream` | CloudWatch Logs | The application's log group and stream, 14-day retention. |
| `App` | Managed Service for Apache Flink (`AWS::KinesisAnalyticsV2::Application`) | `wos-stream-intelligence`: runtime `FLINK-1_20`, code from the artifacts bucket, snapshots enabled, parallelism 2 (1 per KPU), autoscaling off. |
| `AppLogging` | Managed Flink CloudWatch logging option | Points the application at the log stream. |

## Runtime configuration

The application carries one Managed Flink property group, `wos.flink` — plain key-value pairs the job reads at startup. The keys must match exactly what [flink/src/main/java/dev/wanderingos/flink/JobConfig.java](../../flink/src/main/java/dev/wanderingos/flink/JobConfig.java) reads:

| Key | Deployed value |
| --- | --- |
| `bootstrap.servers` | The Confluent broker address (from CDK context). |
| `source.topic` | `wos.events.v1` |
| `sink.topic` | `wos.derived.v1` |
| `group.id` | `wos-flink` |
| `sasl.username` / `sasl.password` | Seeded as `set-after-confluent-signup` — must be replaced by hand (see Known issues). |

When the SASL values are present the job authenticates to Kafka with SASL_SSL/PLAIN (username-and-password login over TLS — the Confluent API key and secret); when they are absent it speaks plaintext, which is how it talks to the local Redpanda broker in development.

## IAM in plain English

The execution role may: read the artifacts bucket (to fetch the job JAR — Managed Flink validates this at application creation); read the Confluent secret; and write to its own log group. The secret grant is currently unexercised: the job reads its credentials from the runtime properties above and never calls Secrets Manager.

## Inputs and outputs

**Props** ([`FlinkStackProps`](../lib/flink-stack.ts)): the shared `WosConfig` plus the `core` stack (artifacts bucket) and `bus` stack (Confluent secret). The one config field it reads is `confluentBootstrap` (see [wos-bus-stack.md](wos-bus-stack.md) for how that value is seeded and kept stable).

**Outputs**: CloudFormation output `ApplicationName` = `wos-stream-intelligence`. The live-up/live-down scripts address the application by the same name — the default of their `WOS_MSF_APP` variable — rather than reading this output; the CI workflow never touches the application, it only replaces the JAR in S3.

## Why it is built this way

- **Why is the application defined but never started by CDK?** A defined-but-stopped Managed Flink application costs $0; a running one costs about $5.30/day at the 2-KPU minimum (a KPU — Kinesis Processing Unit — is 1 vCPU and 4 GB of memory). Derived events only matter while a trip is being lived, so the application runs only between `just live-up` and `just live-down`, and snapshots carry its state across the gap.
- **Why is autoscaling off?** The 2-KPU floor *is* the cost model; autoscaling could silently scale past it. The source topic's 6 partitions cap useful parallelism anyway.
- **Why does the stack call `applyBefore()` on the IAM grants?** Managed Flink verifies it can read the JAR from S3 at application *creation*, but CDK grants materialize as separate IAM policy resources that the application does not implicitly depend on. Without the explicit ordering, the first deploy races the policy attachment and fails with "unable to get the specified fileKey".
- **Why are the Kafka credentials plain runtime properties instead of a secret reference?** Managed Flink runtime properties cannot reference Secrets Manager, and the job reads only those properties — so, uniquely in this platform, the Confluent SASL values live as application configuration that must be set by hand after Confluent signup. Every Lambda in the system instead resolves a secret ARN at cold start.
- **Why snapshots?** `snapshotsEnabled: true` plus stop-with-savepoint means `live-down` followed by `live-up` resumes the job's state (windows, offsets) rather than reprocessing the topic from scratch.

## Known issues

- **The deployed SASL properties were placeholders as of July 6, 2026** (verified against the live application with `aws kinesisanalyticsv2 describe-application`): `sasl.username` and `sasl.password` in the `wos.flink` property group read `set-after-confluent-signup`, and nothing in the deploy pipeline or in `live-up` replaced them. In that state, `just live-up` starts a job that cannot authenticate to Kafka. A fix is in flight ([PR #44](https://github.com/mikewheel/basic_event_producer_ios/pull/44)): the job fetches the credentials from the Confluent secret in Secrets Manager at startup via a `secret.arn` property, and `live-up` gains a preflight that refuses to start while placeholders remain. The Known-issues section of [flink/README.md](../../flink/README.md) shows how to check which state the deployed application is in.

## As deployed (July 2026)

Live in AWS account 458443189947, us-east-1: application `wos-stream-intelligence`, runtime `FLINK-1_20`, status `READY` — deployed but stopped, which is its intended resting state. The roughly 20 MB JAR sits in the artifacts bucket. The application has never been started in production; the `wos.events.v1` to `wos.derived.v1` flow is integration-tested (Gradle tests plus a local Redpanda-and-Flink Docker environment) but not yet exercised in production.

## Build, test, deploy

- Job tests (no AWS needed): `./gradlew -p flink test`. Local end-to-end run: [flink/dev/docker-compose.yml](../../flink/dev/docker-compose.yml) (Redpanda + Flink).
- Infra tests (in-memory synthesis): `cd infra && npm test`. Synthesize templates: `cd infra && npm run synth`.
- Ship the JAR: merge a change under `flink/**` to `main`; the `flink` workflow builds and uploads it. The stack itself deploys via CI on merge like every other stack; first deploy uses `just bootstrap-*` (see [docs/GETTING_STARTED.md](../../docs/GETTING_STARTED.md)).
- Operate: `just live-up` / `just live-down` (needs AWS credentials and the `aws` CLI).

## Where to look next

- [infra/lib/flink-stack.ts](../lib/flink-stack.ts) — the stack definition.
- [flink/README.md](../../flink/README.md) — the job itself: what a stay is and how the operators work.
- [wos-graph-stack.md](wos-graph-stack.md) — the main consumer of `wos.derived.v1`.
- [docs/PRD.md](../../docs/PRD.md) §11.2 (live-trip operations) and §16.3 (Flink cost model).
