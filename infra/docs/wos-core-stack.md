# WosCoreStack

Storage shared by every other stack (three S3 buckets, three DynamoDB tables, the API token list) and the account's cost alerts. It runs no compute. Source: [lib/core-stack.ts](../lib/core-stack.ts).

![Core storage, its writers and readers, and cost alerts](../../docs/diagrams/stack-core.svg)

## Storage

| Logical name | Service | Contents | On stack delete |
| --- | --- | --- | --- |
| `ArchiveBucket` | S3, versioned | Every event as JSON at `events/YYYY/MM/DD/<eventId>/event.json`. `just replay` rebuilds the graph from it. | kept |
| `AssetsBucket` | S3 | Photos, video and audio. `assets/<eventId>/attachment.<ext>` holds the attachment of an accepted event. `uploads/<eventId>/attachment.<ext>` holds a file sent through a `/v1/uploads` link until its event arrives. | kept |
| `ArtifactsBucket` | S3 | The Flink job JAR | deleted; empty it first |
| `LedgerTable` | DynamoDB | One row per event with its produced, archived and graphed timestamps; per-trip visibility, deletion and publish state; edits and deletes; the last dependency check | kept |
| `InboxTable` | DynamoDB | Bot replies waiting for the phone. Rows expire after 30 days through the `ttl` attribute. | deleted |
| `ZonesTable` | DynamoDB | Privacy zones | kept |
| `TokensParam` | SSM parameter `/wos/tokens` | JSON list of SHA-256 token hashes with role, label and expiry | deleted |

- All buckets block public access, encrypt at rest and require TLS.
- The assets bucket deletes objects under `uploads/` 7 days after they were written, and incomplete multipart uploads after 7 days. Nothing under `assets/` expires.
- The publishers tag an original voice note or video that the cleaner refused with `wos-media-refused` ([publisher README](../../services/publisher/README.md#voice-notes-and-videos)). No lifecycle rule reads tags.
- All tables are on-demand with string keys `pk` and `sk`. The services that write the items define their shape.
- The ledger has point-in-time recovery and an index `gsi1`. Event rows are keyed there by trip id and receipt sequence, and the live-publisher lists its pending page rebuilds under `PUBLISH#PENDING`.
- `/wos/tokens` starts as `[]`. Use `just mint-token`, `list-tokens` and `revoke-token` to manage it ([tools/README.md](../../tools/README.md)).

## Cost controls

| Resource | Alerts when | Goes to |
| --- | --- | --- |
| `MonthlyBudget` | Actual spend passes 50, 80 or 100% of `budgetUsd` | Email and the `CostAlerts` topic |
| `MonthlyBudget` | Forecast spend passes 100% | Email |
| `AnomalySubscription` | A service's spend is $10 or more above normal (checked daily) | Email |
| `BillingAlarm` | Estimated monthly charges pass $150 | `CostAlerts` topic |

`CostAlerts` is an SNS topic with one email subscription. Every CloudWatch alarm in the project sends to it. AWS emails a confirmation link after the first deploy, and no alarm reaches anybody until it is clicked.

## Configuration

| Context key | Default | Effect |
| --- | --- | --- |
| `alertEmail` | `mbw@mbw.dev` | Recipient of every alert |
| `budgetUsd` | `60` | Monthly budget in USD |

## Outputs

CloudFormation generates the bucket and table names, so read them from the outputs. `just bootstrap-ci-vars` copies three of them into GitHub Actions variables.

| Output | GitHub variable |
| --- | --- |
| `ArchiveBucketName` | `WOS_ARCHIVE_BUCKET` |
| `ArtifactsBucketName` | `WOS_ARTIFACTS_BUCKET` |
| `LedgerTableName` | `WOS_LEDGER_TABLE` |
| `AssetsBucketName` | |
| `ZonesTableName` | |

## Permissions

The stack defines no roles. Each stack that owns a Lambda grants that function access to the resources here.
