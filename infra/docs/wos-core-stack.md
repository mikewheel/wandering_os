# WosCoreStack — storage and cost controls

WosCoreStack is the CloudFormation stack (a versioned bundle of AWS resources deployed as one unit) that holds everything in Wandering OS that must outlive any individual service: three S3 buckets, three DynamoDB tables, and the bearer-token parameter, plus all of the platform's cost-control machinery (a monthly budget, a cost-anomaly monitor, and a billing alarm). It contains no compute at all — every Lambda, queue, and API lives in another stack that receives this one as a typed prop. The stack is defined in [infra/lib/core-stack.ts](../lib/core-stack.ts) using the AWS CDK, an infrastructure-as-code framework that compiles TypeScript into CloudFormation templates.

## How it fits

![WosCoreStack resources and consumers](../../docs/diagrams/stack-core.svg)

Diagram index, sources, and editable Lucid versions: [docs/diagrams](../../docs/diagrams/README.md)

The stack factory in [infra/lib/app.ts](../lib/app.ts) builds WosCoreStack second (right after DNS) and then hands it to all eight stacks built after it as a `core` prop. That is how the produce Lambda knows which bucket stores photo blobs, how the archiver knows which table to stamp, and how the CI deploy role scopes its smoke-test grant to exactly one table. The archive bucket is the system of record for the whole platform: the graph database can always be rebuilt from it with `just replay`.

This stack consumes nothing at runtime. It produces storage that other stacks read and write, and four declared CloudFormation outputs (bucket and table names), two of which feed GitHub Actions variables (see below).

## Resources

| Logical name | AWS service | What it is for |
| --- | --- | --- |
| `ArchiveBucket` | S3 | Permanent archive of every event as JSON (`events/YYYY/MM/DD/<eventId>/event.json`). Versioned; retained if the stack is ever deleted. |
| `AssetsBucket` | S3 | Binary blobs (photos, video, audio) uploaded through `POST /v1/produce`. Retained on stack delete. |
| `ArtifactsBucket` | S3 | Build artifacts, currently just the Flink job jar. Deletable on stack delete (see decisions below). |
| `LedgerTable` | DynamoDB | One bookkeeping row per event: produced, archived, graphed timestamps. Has a global secondary index `gsi1`. |
| `InboxTable` | DynamoDB | Bot replies waiting for the phone to poll them. Rows expire via the `ttl` attribute. |
| `ZonesTable` | DynamoDB | Privacy zones — coordinates that must never reach friend-facing surfaces. Retained on stack delete. |
| `TokensParam` | SSM Parameter Store | `/wos/tokens`: the list of API bearer-token hashes. Starts as `[]`; real entries are minted with `just mint-token`. |
| `CostAlerts` | SNS | Notification topic for cost alerts, with an email subscription to the alert address. |
| `MonthlyBudget` | AWS Budgets | `wandering-os-monthly`: the monthly cost budget (default 60 USD). |
| `AnomalyMonitor` / `AnomalySubscription` | Cost Explorer | `wandering-os-account` / `wandering-os-anomalies`: daily email when any AWS service's spend deviates by 10 USD or more. |
| `BillingAlarm` | CloudWatch | Alarms when the account's `EstimatedCharges` metric exceeds 150 USD; publishes to `CostAlerts`. |

All three tables use generic string keys `pk` (partition) and `sk` (sort); item shapes are owned by the services that write them, not by this stack. All three buckets block public access, use S3-managed encryption, and require TLS.

## Inputs and outputs

**Props** ([`CoreStackProps`](../lib/core-stack.ts)): the shared `WosConfig` object. The two config fields this stack reads are CDK context values defined in [infra/lib/config.ts](../lib/config.ts):

| Context key | Default | Used for |
| --- | --- | --- |
| `alertEmail` | `mbw@mbw.dev` | Recipient of budget, anomaly, and billing-alarm notifications. |
| `budgetUsd` | `60` | Monthly budget limit in USD. |

**Outputs**:

| Output | Value | Feeds GitHub Actions variable |
| --- | --- | --- |
| `ArchiveBucketName` | Archive bucket name | — |
| `AssetsBucketName` | Assets bucket name | — |
| `ArtifactsBucketName` | Artifacts bucket name | `WOS_ARTIFACTS_BUCKET` |
| `LedgerTableName` | Ledger table name | `WOS_LEDGER_TABLE` |

Bucket and table names are CloudFormation-generated, not hand-picked, so the outputs are the only reliable way to learn them. [bootstrap/set-ci-vars.sh](../../bootstrap/set-ci-vars.sh) copies `ArtifactsBucketName` and `LedgerTableName` into the GitHub repository variables that the deploy workflows read.

## IAM in plain English

WosCoreStack defines no IAM roles, users, or policies of its own. Access control works the other way around: stacks that own compute receive this stack's constructs as props and attach their own narrowly scoped grants. For example, [WosCiStack](wos-ci-stack.md) grants the deploy role `GetItem` and `DeleteItem` on the ledger table only, and nothing else here.

## Why it is built this way

- **Retention policies differ on purpose.** The archive and assets buckets and the ledger and zones tables carry `RemovalPolicy.RETAIN` — deleting the stack leaves the data behind, because events, media, and privacy configuration are irreplaceable. The inbox table and artifacts bucket use `DESTROY` because their contents are transient or re-creatable ([infra/lib/core-stack.ts](../lib/core-stack.ts)).
- **The artifacts bucket is `DESTROY` but not `autoDeleteObjects`.** Skipping `autoDeleteObjects` avoids the extra custom-resource Lambda the CDK would otherwise create, at the cost of having to empty the bucket by hand before a stack delete. Artifacts (the Flink jar) are rebuilt by CI, so nothing of value is at risk.
- **A 150 USD CloudWatch alarm sits on top of a 60 USD budget.** Belt and suspenders (PRD §16.6): AWS Budgets evaluates on a delay, while the `AWS/Billing EstimatedCharges` metric updates roughly every six hours through a separate mechanism. If the budget path fails or lags, the alarm is the independent backstop.
- **`/wos/tokens` is a plain String parameter, not a SecureString or a Secrets Manager secret.** It stores only SHA-256 hashes of bearer tokens, never the tokens themselves, so there is nothing secret in it — and a standard parameter is free where every Secrets Manager secret costs $0.40/month (PRD §16.8). The description in code still shows the original `[{hash, role, label}]` shape; newer entries also carry `createdAt`/`expiresAt` (the shape is owned by `services/shared`).
- **The ledger's `gsi1` index has a writer but no reader today.** The API stamps `gsi1pk`/`gsi1sk` (trip id / receipt ULID — a timestamp-sortable unique id) on every event, but no code queries the index yet. It is reserved capacity for trip-ordered event listing.
- **Tags are enforced, not just applied.** [infra/lib/tags.ts](../lib/tags.ts) installs a CDK Aspect that fails synthesis if any resource in the stack is missing the `project`/`stack`/`env` tags — the FinOps rule from PRD §16.6. [infra/test/synth.test.ts](../test/synth.test.ts) asserts the tags are present on every stack.

## As deployed (July 2026)

Live in AWS account 458443189947, us-east-1. The generated resource names there:

- Archive: `woscorestack-archivebucket9decbf5d-ynewnuz9zuie` — holds event JSON under keys like `events/2026/07/05/<eventId>/event.json`.
- Assets: `woscorestack-assetsbucket5cb76180-sqxgz4vmov88` — currently empty (no media captured against production yet).
- Artifacts: `woscorestack-artifactsbucket2aac5544-azdpg6m8yj7i` — holds the roughly 20 MB Flink jar.
- Tables: `WosCoreStack-LedgerTable38A58B60-…` (9 items), `WosCoreStack-InboxTableE3C19927-…` (0 items), `WosCoreStack-ZonesTableF161C99C-…` (0 items).

Cost posture at the July 2026 survey: actual month-to-date spend was $1.04 against the $60 budget. The budget notifies at 50, 80, and 100 percent of actual spend (email plus the SNS topic) and at 100 percent forecasted (email only); the anomaly monitor emails daily for anomalies of $10 or more.

## Known issues

- **The CostAlerts email subscription was never confirmed.** SNS email subscriptions require the recipient to click a confirmation link; that never happened, the pending subscription expired, and the topic now has zero subscribers in the live account. Net effect: the $150 billing alarm currently notifies nobody. Budget and anomaly emails still arrive, because AWS Budgets and Cost Explorer subscribe the address directly rather than through SNS. Fix: re-subscribe `mbw@mbw.dev` to the topic and confirm, or redeploy the subscription.

## Build, test, deploy

- Tests (in-memory synthesis, no AWS credentials or Docker): `cd infra && npm test`. The synth tests assert this stack's budget amounts, tag enforcement, and the repo-wide no-NAT/no-MSK rules.
- Synthesize templates: `cd infra && npm run synth`.
- Deploy: never hand-run `cdk deploy`. First deploy and break-glass use `just bootstrap-*` (see [docs/GETTING_STARTED.md](../../docs/GETTING_STARTED.md)); after go-live, every change ships via CI on merge to `main`.

## Where to look next

- [infra/lib/core-stack.ts](../lib/core-stack.ts) — the stack definition.
- [wos-ci-stack.md](wos-ci-stack.md) — the deploy role that touches this stack's ledger table and artifacts bucket.
- [docs/PRD.md](../../docs/PRD.md) §5.1 (stack roster) and §16 (FinOps rules).
