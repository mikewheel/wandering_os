# WosFlinkStack

Defines `wos-stream-intelligence`, the Managed Service for Apache Flink application that derives stays and live statistics from `wos.events.v1` and writes them to `wos.derived.v1`. The stack creates the application stopped. Source: [lib/flink-stack.ts](../lib/flink-stack.ts).

![JAR path, runtime configuration and start/stop commands](../../docs/diagrams/stack-flink.svg)

The job's code and operators are covered in [flink/README.md](../../flink/README.md).

## Running it

A stopped application costs nothing. A running one costs about $5.30 a day at its fixed size of 2 KPUs.

| Action | Command | Effect |
| --- | --- | --- |
| Start | `just live-up`, or the live switch in the app | Restores the latest snapshot and waits for `RUNNING` |
| Stop | `just live-down`, or the switch | Takes a savepoint and waits for `READY` |
| Ship a new JAR | `gh workflow run flink-deploy.yml --ref main` | Uploads the JAR and updates the application. The application must be stopped. |

Managed Flink pins the JAR by version. Uploading a file under the same S3 key changes nothing until `update-application` runs, which `flink-deploy.yml` does.

## Resources

| Logical name | Service | Details |
| --- | --- | --- |
| `App` | Managed Flink | Runtime `FLINK-2_3` (Flink 2.3.0 on Java 17), parallelism 2, autoscaling off, snapshots on. Code at `flink/wos-stream-intelligence-all.jar` in the artifacts bucket. |
| `MsfExecutionRole` | IAM | The role the job runs as |
| `MsfLogs`, `MsfStream`, `AppLogging` | CloudWatch Logs | Kept 14 days |

The runtime and `flinkVersion` in [flink/build.gradle](../../flink/build.gradle) name the same Flink version. A synth test and the Flink test `RuntimeVersionTest` fail when they differ, so a Flink upgrade changes both.

AWS checks that the JAR exists when it creates the application, so upload the JAR before the first deploy of this stack (`just bootstrap-flink-jar`).

## Configuration

The job reads the property group `wos.flink` at startup, in [JobConfig.java](../../flink/src/main/java/dev/wanderingos/flink/JobConfig.java). The keys must match on both sides.

| Key | Value |
| --- | --- |
| `bootstrap.servers` | `confluentBootstrap` from context |
| `source.topic` | `wos.events.v1` |
| `sink.topic` | `wos.derived.v1` |
| `group.id` | `wos-flink` |
| `secret.arn` | The Confluent secret in [WosBusStack](wos-bus-stack.md) |

The job fetches the Kafka credentials from `secret.arn` when it starts, and fails at startup if the secret still holds its placeholder.

## Outputs

`ApplicationName`. The name comes from the constant `MSF_APP_NAME`, which [WosApiStack](wos-api-stack.md) and [WosCiStack](wos-ci-stack.md) use to scope their permissions. The scripts in `tools/bin` repeat it as the default of `WOS_MSF_APP`.

## Permissions

The execution role can read the artifacts bucket and the Confluent secret and write to its own log group.
