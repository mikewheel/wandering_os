# Observability

This doc answers one question: once Wandering OS is running, how do you see inside it?
The short answer is CloudWatch (AWS's built-in metrics, logs, and alarms service) plus a
handful of deliberate, low-cost guardrails: structured JSON logs from every service, seven
alarms, a monthly budget, a dead-letter queue for poison messages, a health endpoint, and a
post-deploy smoke test that pushes a real event through the whole pipeline. There is no paid
observability vendor and no dashboard — and, as of July 2026, no alarm that actually reaches
a human (see [the honest gaps](#the-honest-gaps-a-prioritized-to-do-list)).

![Observability overview](diagrams/observability.svg)

Diagram index, sources, and editable Lucid versions: [docs/diagrams](diagrams/README.md)

## What exists

### Logs

Every service Lambda writes single-line JSON to its CloudWatch log group through one
shared logger, [`createLogger(component)`](../services/shared/src/logger.ts). Each line has
fixed keys `level`, `component`, `msg`, `time`, plus free-form fields such as `eventId` and
`tripId` — so CloudWatch Logs Insights queries can filter any log group by component or
follow a single event across services:

```json
{"level":"info","component":"graph-writer","msg":"processed","time":"2026-07-05T18:22:11.482Z","eventId":"7f7fdb2e-…","type":"note","tripId":"sf-jun-2026","outcome":"created","topic":"wos.events.v1","offset":1234}
```

Since July 2026 every Lambda declares an explicit, CDK-owned log group with 30-day
retention ([`infra/lib/logging.ts`](../infra/lib/logging.ts)); a synth-time test in
[`infra/test/synth.test.ts`](../infra/test/synth.test.ts) fails CI if any function lacks
one or any group is unbounded. These groups are CDK-named — they do **not** follow the
Lambda default `/aws/lambda/<function name>` — so search the CloudWatch console by the
stack-plus-construct prefixes below (CloudFormation appends a random suffix to each).

One transition caveat. Merging to `main` no longer deploys anything (since July 2026
deploys are manual workflow dispatches — see [docs/DELIVERY.md](DELIVERY.md)), so until
the next `backend-deploy` dispatch the live account keeps the old naming: each function
writes to an auto-created `/aws/lambda/<function name>` group. Those groups kept logs
forever until July 6, 2026, when their retention was capped at 30 days by hand
(`aws logs put-retention-policy`). After the dispatch, the functions switch to the
CDK-owned groups; the old groups stop receiving logs, drain empty within 30 days, and can
then be deleted.

| Component | Log group prefix (after the next `backend-deploy` dispatch) | Live group until then |
|---|---|---|
| Produce API (`produce`) | `WosApiStack-ProduceLogs` | `/aws/lambda/WosApiStack-ProduceFn` |
| Inbox read API (`consume`) | `WosApiStack-ConsumeLogs` | `/aws/lambda/WosApiStack-ConsumeFn` |
| Privacy zones API (`zones`) | `WosApiStack-ZonesLogs` | `/aws/lambda/WosApiStack-ZonesFn` |
| Health endpoint | `WosApiStack-HealthLogs` | `/aws/lambda/WosApiStack-HealthFn` |
| Archiver (`archiver`) | `WosBusStack-ArchiverLogs` | `/aws/lambda/WosBusStack-ArchiverFn` |
| Graph-writer (`graph-writer`) | `WosGraphStack-GraphWriterLogs` | `/aws/lambda/WosGraphStack-GraphWriterFn` |
| Live-publisher (`live-publisher`) | `WosWebStack-LivePublisherLogs` | `/aws/lambda/WosWebStack-LivePublisherFn` |
| Publisher (`publisher`) | `WosWebStack-PublisherLogs` | Does not exist yet¹ |
| Bot responder (`responder`) | `WosBotStack-ResponderLogs` | Does not exist yet¹ |
| MCP server (`mcp`) | `WosMcpStack-McpLogs` | `/aws/lambda/WosMcpStack-McpFn` |
| Flink job | `WosFlinkStack-MsfLogs` (unchanged) | Same |

¹ Lambda auto-creates a `/aws/lambda/` group only on first invocation, and neither the
publisher nor the responder has ever run in production (no trip has been published and no
bot job has been produced yet); both paths are integration-tested. The CDK-owned groups
exist from deploy time instead, so after the dispatch "never invoked" looks like an empty
group (no log streams), not a missing one.

Retention is 30 days for every group in the table except the Flink group's 14
([`infra/lib/flink-stack.ts`](../infra/lib/flink-stack.ts), INFO level). And the Flink
job's own Java code contains no logger calls, so `MsfLogs` shows framework logs (job
lifecycle, checkpoints, connector errors) only.

### The seven alarms

All alarms live in CloudWatch and treat missing data as "not breaching" — the pipeline is
idle between trips, and silence must not page. Physical alarm names are generated from
`<stack name>-<construct name>-<suffix>`; search the CloudWatch console by construct name.

| Alarm (stack) | What it watches | Breaches when | Action |
|---|---|---|---|
| `BillingAlarm` ([WosCoreStack](../infra/lib/core-stack.ts)) | `AWS/Billing EstimatedCharges`, max over 6 h | > $150 | Publishes to SNS topic `CostAlerts` — which currently has **zero confirmed subscribers** |
| `DltDepthAlarm` ([WosBusStack](../infra/lib/bus-stack.ts)) | Visible messages in SQS queue `wos-events-dlt` | ≥ 1 message | None |
| `OffsetLagAlarm` for the archiver ([WosBusStack](../infra/lib/kafka-consumer.ts)) | `AWS/Lambda OffsetLag` on the archiver function | > 1000 for 30 min (six 5-min periods) | None |
| `OffsetLagAlarm` for the graph-writer ([WosGraphStack](../infra/lib/kafka-consumer.ts)) | Same, graph-writer function | Same | None |
| `OffsetLagAlarm` for the responder ([WosBotStack](../infra/lib/kafka-consumer.ts)) | Same, responder function | Same | None |
| `OffsetLagAlarm` for the live-publisher ([WosWebStack](../infra/lib/web-stack.ts)) | Same, live-publisher function | Same | None |
| `Api5xxAlarm` ([WosApiStack](../infra/lib/api-stack.ts)) | 5xx count on the `wos-api` HTTP API | > 5 per 5 min, three consecutive periods | None |

"Offset lag" is how far a Kafka consumer has fallen behind the newest message on its topic
(Kafka is the event bus every service reads from). Lambda publishes it per consumer function,
so each of the four consumers gets its own alarm. The alarm definitions are enforced by
synth-time tests in [`infra/test/synth.test.ts`](../infra/test/synth.test.ts), which fail CI
if the budget, tags, or DLT alarm ever disappear.

### Cost guardrails

Most of the monitoring budget went to watching money, not correctness
([`infra/lib/core-stack.ts`](../infra/lib/core-stack.ts)):

- **Budget `wandering-os-monthly`** — $60/month, emails `alertEmail` (default `mbw@mbw.dev`,
  [`infra/lib/config.ts`](../infra/lib/config.ts)) at 50%, 80%, and 100% of actual spend and
  at 100% forecasted. These emails work: AWS Budgets delivers to the address directly.
- **Cost Anomaly Monitor `wandering-os-account`** — emails daily on any spend anomaly of $10
  or more, also directly to `alertEmail`.
- **`BillingAlarm`** — a second, independent tripwire at $150 (budgets evaluate slowly; a
  metric alarm reacts within hours). It is the only alarm in the account with an action, but
  that action publishes to the `CostAlerts` SNS topic (SNS is AWS's notification service),
  and the topic's email subscription was never confirmed, so today it notifies nobody.

The whole cost apparatus depends on tagging: a CDK Aspect — a hook that visits every
resource at synth time ([`infra/lib/tags.ts`](../infra/lib/tags.ts)) — stamps
`project`/`stack`/`env` on every resource and fails the build if anything is untagged,
which is what makes per-stack cost grouping possible.

### The dead-letter queue

Every Kafka consumer's event source mapping names the SQS queue `wos-events-dlt` as its
on-failure destination ([`infra/lib/kafka-consumer.ts`](../infra/lib/kafka-consumer.ts)). If
a handler keeps throwing on a batch, Lambda retries and then delivers a failure record to the
queue. Two things matter for triage:

- **The record holds pointers, not the payload** — the topic, partition, and offset range of
  the failed batch. To see the actual event you go back to the Kafka topic by offset, or to
  the S3 archive.
- **You have 14 days** — the queue's message retention. If the Kafka topic's own retention is
  shorter than your triage delay, the S3 archive is the only remaining copy.

The PRD calls this the `wos.events.dlt` topic; it is an SQS queue in practice because
Lambda's self-managed-Kafka event sources can only dead-letter to SQS, SNS, or S3
([`infra/lib/bus-stack.ts`](../infra/lib/bus-stack.ts)).

### The health endpoint

`GET https://api.travel.michaelwheeler.ai/v1/health` returns which build is live
([`services/api/src/health.ts`](../services/api/src/health.ts)):

```json
{"ok":true,"service":"wos-api","sha":"9436c6e","time":"2026-07-05T18:00:00.000Z"}
```

`sha` is the git commit baked in at deploy time (`dev` for local synths). Nothing calls this
endpoint automatically — it is for humans with curl, typically to confirm a deploy landed.

### The post-deploy smoke test — the de-facto canary

At the end of every backend deploy — since July 2026 a manual dispatch of the
`backend-deploy` workflow, not a merge to `main` —
[`tools/src/smoke.ts`](../tools/src/smoke.ts) POSTs a fixture event to
`POST /v1/produce`, polls the DynamoDB ledger until the graph-writer stamps `graphedAt` (90-second
deadline), optionally asserts the event is queryable through the MCP endpoint, then deletes its
test data ([`.github/workflows/backend-deploy.yml`](../.github/workflows/backend-deploy.yml)). The ledger row it
polls records each stage's progress independently — `status: "produced"`, then `archivedAt`,
then `graphedAt` — so a stall tells you exactly which consumer stopped.

This is the closest thing the system has to a canary (a scheduled probe that exercises the
real path). Two caveats:

- It runs **only on deploy**, not on a schedule. Between deploys, nothing probes the
  pipeline — and since deploys became manual dispatches in July 2026, a merge to `main`
  no longer triggers even this probe.
- If its GitHub Actions variables go missing, it prints `SMOKE SKIPPED` and the job stays
  green — a deliberate pre-go-live choice that is now a trap worth knowing about.

Run it locally with `just bootstrap-smoke` (resolves URLs and table names from CloudFormation
outputs, prompts for an owner token). Until July 2026,
[`bootstrap/smoke.sh`](../bootstrap/smoke.sh) resolved the MCP URL from the raw Lambda
Function URL, which by design returns 403 to anyone who is not CloudFront — so the local
smoke's MCP step failed even against a healthy deployment. It now reads the same public
CloudFront `/mcp` URL CI uses (the `WosWebStack` `McpPublicUrl` output).

### The cost report

`just cost-report` ([`tools/bin/cost-report.sh`](../tools/bin/cost-report.sh)) queries AWS
Cost Explorer for the last 30 days, filtered to `project=wandering-os` and grouped by the
`stack` tag, then prints a monthly-ritual checklist. Roughly half the platform's spend —
Confluent Cloud (Kafka), Neo4j Aura (the graph database), and Anthropic (the bot's model
calls) — bills outside AWS, so those numbers are manual paste-ins from each vendor console.

## Where to look first, symptom by symptom

### Produce failing (iPhone events not landing)

1. `curl https://api.travel.michaelwheeler.ai/v1/health` — is the API up at all, and on the
   expected `sha`?
2. Logs: the produce function's log group — `WosApiStack-ProduceLogs…`, or
   `/aws/lambda/WosApiStack-ProduceFn…` until the next `backend-deploy` dispatch (see
   [the log-group table](#logs)) — look for `"msg":"produce failed"` lines (the
   `err` field says why — Kafka auth or connectivity, S3, DynamoDB). Payload-validation
   failures return 400 to the app without logging a `produce failed` line.
3. Alarms: `Api5xxAlarm` state and the underlying 5xx metric on `wos-api`.
4. Remember the iOS app's outbox retries mask short outages — a healthy-looking API with a
   backlog on the phone means the outage already passed. Persistent 401/403s (an expired
   token) trip nothing server-side; check the app's Outbox "Last error" row.

### A consumer is lagging

1. Metrics: `AWS/Lambda OffsetLag`, dimensioned by function name, for the archiver,
   graph-writer, responder, and live-publisher — or the four `OffsetLagAlarm` states.
2. Logs: the lagging consumer's per-event lines — `archived` (archiver), `processed`
   (graph-writer), `job processed` (responder). Absence of lines with an enabled event source
   means the handler is failing before it can log.
3. Queue: `wos-events-dlt` depth and `DltDepthAlarm` — repeated batch failures end up here.

### Graph behind (events archived but not in the graph)

1. Ledger: fetch the row `pk=EV#<eventId>, sk=META` for a recent event. `archivedAt` present
   with `graphedAt` missing isolates the problem to the graph-writer.
2. Logs: the graph-writer's log group (`WosGraphStack-GraphWriterLogs…`) — each
   `processed` line carries an
   `outcome` field per event; errors here usually mean AuraDB credentials or connectivity.
3. Alarm: the graph-writer's `OffsetLagAlarm` (WosGraphStack) confirms whether it is falling
   behind or failing outright.

### Bot not replying

The responder path is integration-tested but has never run in production, so start from
"did anything reach it at all":

1. Has the responder ever been invoked? Until the next `backend-deploy` dispatch, a
   missing `/aws/lambda/WosBotStack-ResponderFn…` group means it has never run; after
   the dispatch its `WosBotStack-ResponderLogs…` group exists from deploy time, so look
   for an empty group (no log streams) instead. If it has never run,
   check that an `@bot` event actually reached the pipeline and that the
   graph-writer produced a job onto the `wos.bot.jobs.v1` topic (the graph-writer, not Flink,
   republishes `@bot` events there; look for its `processed` lines on the asking event).
2. Logs: `job processed` lines with their `outcome` field.
3. Queue: `wos-events-dlt` — a poison job dead-letters like any other batch.
4. Cap: the responder stops after `WOS_BOT_DAILY_CAP` (30) replies per day, tracked in the
   inbox table.
5. Secrets: confirm the Anthropic API key secret holds a real key rather than the deploy-time
   placeholder — nothing has ever exercised it.

### Published pages stale

1. Logs: the live-publisher's log group (`WosWebStack-LivePublisherLogs…`) — `debounced`
   versus `regenerated` lines
   say exactly why nothing changed (regeneration is debounced by `WOS_DEBOUNCE_SEC`, default
   45 seconds).
2. Ledger: the `TRIP#<id>` publish marker's `lastPublishedAt` shows the last successful write.
3. Alarm: the live-publisher's `OffsetLagAlarm` (WosWebStack).
4. Caching: CloudFront serves `live.json` uncached and `data.json` with a 30-second TTL, but
   everything else under `trips/*` caches for up to a year — a "stale" page may be a stale
   browser or CDN copy of an asset, not a publisher problem. Note that no real trip has been
   published yet; the full publish flow is integration-tested, not production-exercised.

## The honest gaps: a prioritized to-do list

1. **Today, nothing pages anyone.** Only `BillingAlarm` has an action, and its target — the
   `CostAlerts` SNS topic — was found with zero confirmed subscribers in the live account on
   July 6, 2026 (the confirmation email was never clicked, so the pending subscription
   expired). Budget and anomaly emails still arrive because those subsystems email the
   address directly. A re-subscription for `mbw@mbw.dev` is pending email confirmation;
   verify with `aws sns list-subscriptions-by-topic` — it should show a subscription ARN,
   not `PendingConfirmation`.
2. **The deployed Flink job cannot reach Kafka (fixed in code July 2026, pending
   deploy).** [PR #44](https://github.com/mikewheel/basic_event_producer_ios/pull/44)
   makes the job fetch its Confluent credentials from Secrets Manager at startup, and
   `just live-up` now preflights the deployed application and refuses to start while
   placeholder credentials remain — the old silent failure is now a loud one. The live
   account, however, still runs the pre-merge state: the deployed application's
   `sasl.username`/`sasl.password` runtime properties were verified to be
   `set-after-confluent-signup` placeholders on July 6, 2026, and stay that way until
   both a `backend-deploy` dispatch (rewrites the application's property map to carry
   the secret ARN) and a `flink-deploy` dispatch (uploads the rebuilt jar) run. Treat
   live mode as blocked until then.
3. **Six of the seven alarms are state-only.** The four offset-lag alarms, `DltDepthAlarm`,
   and `Api5xxAlarm` change color in the CloudWatch console and do nothing else. Once the SNS
   topic has a confirmed subscriber, wiring these up is a one-line `addAlarmAction` each.
4. **No dashboard.** There is no CloudWatch dashboard; assembling the pipeline picture means
   visiting each metric and log group individually. The symptom checklists above are the
   substitute.
5. **Log retention — fixed July 2026.** Service Lambda log groups used to keep logs
   forever (the CloudWatch default), a slow cost leak that contradicted the project's
   FinOps posture. [PR #45](https://github.com/mikewheel/basic_event_producer_ios/pull/45)
   gives every Lambda an explicit CDK-owned 30-day log group, enforced by a CI-blocking
   synth test, and the live account's existing groups were capped at 30 days by hand on
   July 6, 2026 — so nothing unbounded remains even before the next deploy dispatch.
6. **No tracing.** There is no X-Ray or equivalent; the de-facto correlation mechanism is the
   `eventId` field the shared logger puts on every line, which works but requires manual
   Logs Insights queries across log groups.

## Where to look next

- [docs/GETTING_STARTED.md](GETTING_STARTED.md) — deploying, bootstrap scripts, and the smoke
  test's place in CI.
- PRD §16 ([docs/PRD.md](PRD.md)) — the FinOps invariants the cost guardrails implement.
