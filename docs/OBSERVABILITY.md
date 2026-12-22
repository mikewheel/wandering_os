# Observability

Logs, metrics and alarms are in CloudWatch, in the project account (us-east-1). To check the whole pipeline at once, run `just bootstrap-smoke`.

![What emits logs and metrics, and where alarms and budgets send them](diagrams/observability.svg)

## Logs

Every Lambda writes one JSON object per line through [`createLogger(component)`](../services/shared/src/logger.ts):

```json
{"level":"info","component":"graph-writer","msg":"processed","time":"2026-07-05T18:22:11.482Z","eventId":"7f7fdb2e-…","type":"note","tripId":"…","outcome":"graphed","topic":"wos.events.v1","offset":1234}
```

CloudFormation adds a random suffix to each log group name, so search by prefix.

| Component | Log group prefix | Messages to look for |
|---|---|---|
| `produce` | `WosApiStack-ProduceLogs` | `accepted`, `batch accepted`, `attachment promoted`, `attachment upload missing`, `staged upload not deleted`, `produce failed` |
| `uploads` | `WosApiStack-UploadsLogs` | `upload link issued`, `uploads failed` |
| `consume` | `WosApiStack-ConsumeLogs` | `consume failed` |
| `zones` | `WosApiStack-ZonesLogs` | `zones replaced`, `zones failed` |
| `trips` | `WosApiStack-TripsLogs` | `publish triggered`, `publish debounced`, `hidden`, `trips failed` |
| `live` | `WosApiStack-LiveLogs` | `live start requested`, `live stop requested`, `live failed` |
| `dependencies` | `WosApiStack-DependencyCheckLogs` | `dependencies ok`, or an error naming what failed |
| `archiver` | `WosBusStack-ArchiverLogs` | `archived` |
| `graph-writer` | `WosGraphStack-GraphWriterLogs` | `processed`, with `outcome` `graphed`, `duplicate`, or `ignored` for an event that was deleted |
| `live-publisher` | `WosWebStack-LivePublisherLogs` | `regenerated`, `debounced`, `hidden` |
| `publisher` | `WosWebStack-PublisherLogs` | `asset publish failed` |
| `responder` | `WosBotStack-ResponderLogs` | `job processed`, with `outcome` `replied`, `interviewed`, `no_gaps`, `capped` or `skipped_…` |
| `mcp` | `WosMcpStack-McpLogs` | `mcp request`, `tool failed`, `query_graph rejected` |
| Flink | `WosFlinkStack-MsfLogs` | Framework messages: job lifecycle, checkpoints, connector errors |

Lambda logs are kept for 30 days and Flink logs for 14.

```bash
# Follow one component
GROUP=$(aws logs describe-log-groups --log-group-name-prefix WosGraphStack-GraphWriterLogs \
  --query 'logGroups[0].logGroupName' --output text)
aws logs tail "$GROUP" --follow
```

To follow one event through the system, select several groups in CloudWatch Logs Insights and run:

```
fields @timestamp, component, msg, outcome
| filter eventId = "<eventId>"
| sort @timestamp
```

## The ledger

Each event has a row in the DynamoDB ledger table that shows how far it got:

| Field | Set by | Meaning |
|---|---|---|
| `status: "produced"` | produce Lambda | Kafka accepted it |
| `archivedAt` | archiver | It is in S3 |
| `graphedAt` | graph-writer | It is in the graph |

```bash
# WOS_LEDGER_TABLE is the WosCoreStack output LedgerTableName
aws dynamodb get-item --table-name "$WOS_LEDGER_TABLE" \
  --key '{"pk":{"S":"EV#<eventId>"},"sk":{"S":"META"}}'
```

## Alarms

| Alarm | Stack | Fires when | Meaning |
|---|---|---|---|
| `DependencyAlarm` | WosApiStack | The dependency check failed twice in an hour, or did not run | Kafka or the graph is unreachable, or a Kafka trigger is disabled |
| `DltDepthAlarm` | WosBusStack | 1 or more messages in `wos-events-dlt` | A consumer gave up on a batch |
| `OffsetLagAlarm` (archiver) | WosBusStack | Lag over 1,000 messages for 30 minutes | Events are reaching S3 late |
| `OffsetLagAlarm` (graph-writer) | WosGraphStack | same | Events are reaching the graph late |
| `OffsetLagAlarm` (responder) | WosBotStack | same | Bot replies are late |
| `OffsetLagAlarm` (live-publisher) | WosWebStack | same | Trip pages are out of date |
| `Api5xxAlarm` | WosApiStack | More than 5 server errors in each of three 5-minute periods | Uploads are failing |
| `BillingAlarm` | WosCoreStack | Estimated AWS charges exceed $150 | Spend is far above normal |

Each alarm emails `alertEmail` through the SNS topic `CostAlerts`.

The other alarms treat missing data as healthy, because the pipeline is idle between trips. A consumer that cannot connect to Kafka reports no lag, so `DependencyAlarm` is the one that shows an outage. It stays in the alarm state while Kafka or the graph is deliberately switched off, and emails once.

```bash
aws cloudwatch describe-alarms --state-value ALARM --query 'MetricAlarms[].AlarmName'
```

## Cost alerts

| Alert | Threshold | Delivery |
|---|---|---|
| Budget `wandering-os-monthly` | 50%, 80% and 100% of $60 spent | Email and SNS |
| | 100% of $60 forecast | Email |
| Anomaly monitor `wandering-os-account` | Unusual spend of $10 or more | Daily email |
| `BillingAlarm` | $150 | SNS |

Emails go to `alertEmail` in [infra/lib/config.ts](../infra/lib/config.ts). SNS delivers nothing until someone clicks the confirmation link AWS sends on the first deploy. Until then this shows `PendingConfirmation` in place of a subscription ARN:

```bash
aws sns list-subscriptions --query "Subscriptions[?contains(TopicArn,'CostAlerts')]"
```

`just cost-report` prints 30 days of AWS spend by stack. Confluent, AuraDB and Anthropic bill separately, so check their consoles too.

## Dead-letter queue

When a consumer keeps failing on a batch, Lambda puts a record in the SQS queue `wos-events-dlt`. The record names the topic, partition and offsets of the batch, and lasts 14 days. The events themselves stay in Kafka and the S3 archive.

1. Read the record. The queue URL is the `WosBusStack` output `DltQueueUrl`.

   ```bash
   aws sqs receive-message --queue-url <DltQueueUrl> --max-number-of-messages 10
   ```

2. Find the cause in the log of the function named in the record, and fix it.
3. For events missing from the graph, run `just replay` ([GETTING_STARTED.md](GETTING_STARTED.md) §18.5).
4. Purge the queue to clear the alarm.

## Health endpoint

`GET /v1/health` needs no token. It returns the deployed commit, which confirms that a deploy landed, and the result of the last dependency check:

```json
{"ok":true,"service":"wos-api","sha":"9436c6e","time":"2026-07-05T18:00:00.000Z",
 "dependencies":{"checkedAt":"2026-07-05T17:48:00.000Z","kafka":true,"graph":true,"triggers":true}}
```

The check runs every 30 minutes. `dependencies` is `null` when the last one is over two hours old. To run it now:

```bash
FN=$(aws lambda list-functions \
  --query "Functions[?starts_with(FunctionName,'WosApiStack-DependencyCheckFn')].FunctionName" --output text)
aws lambda invoke --function-name "$FN" /dev/stdout
```

## Troubleshooting

### Uploads from the phone fail

1. Read **Last error** on the event in the app's Outbox.

   | Status | Meaning |
   |---|---|
   | 401, 403 | The token is wrong or revoked |
   | 413 | A file part over 4 MB, or an upload over the cap for its type: 250 MB, or 50 MB for an image |
   | 415 | An upload of a content type the API does not accept |
   | 409 with `upload_missing` | The event names an upload that is not in the bucket. The upload never finished, or it waited under `uploads/` for more than 7 days. Uploading the file again through a new link clears it |

2. Call `/v1/health` and read `dependencies`.
3. Look for `produce failed` in the `produce` log, or `uploads failed` in the `uploads` log. The `err` field names the failing dependency: Kafka, S3, DynamoDB or SSM.
4. For an attachment sent through an upload link, follow its event id through both logs: `upload link issued`, then `attachment promoted` once the file is at its permanent key. `attachment upload missing` is logged with each 409 `upload_missing`. `staged upload not deleted` is harmless, because the lifecycle rule removes the leftover copy.

### Events are accepted but go no further

1. Read the event's ledger row. The missing field names the stage that stopped.
2. Check the Kafka trigger of that consumer. `LastProcessingResult` reports connection and authentication errors.

   ```bash
   aws lambda list-event-source-mappings \
     --query 'EventSourceMappings[].[UUID,FunctionArn,State,LastProcessingResult]' --output table
   ```

   Lambda disables a trigger that cannot reach Kafka for a long time. After fixing the cause, turn it back on with `aws lambda update-event-source-mapping --uuid <uuid> --enabled`.

3. Read the consumer's log, then the dead-letter queue.
4. If only `graphedAt` is missing, check the AuraDB instance and its secret.

### The bot does not reply

1. Look for `job processed` in the `responder` log. `capped` means it reached the limit of 30 replies a day. The bot says so once, in reply to the first message over the limit.
2. With no such lines, check that the graph-writer logged `processed` for the event. The graph-writer queues bot jobs on `wos.bot.jobs.v1`.
3. Check that the Anthropic secret holds a real key, and that `just list-tokens` shows a `responder` entry.

### A trip page is out of date

1. Read the `live-publisher` log. `debounced` means the last rebuild was under 45 seconds ago, and `hidden` means the trip was unpublished.
2. With no such lines, check that the graph-writer logged `processed` for the event. The live-publisher sees an event only after the graph-writer has stored it.
3. Check `lastPublishedAt` in the ledger row `pk=TRIP#<tripId>`, `sk=PUBLISH`.
4. Allow for caching: CloudFront keeps `data.json` for 30 seconds and images for up to a year.
5. Rebuild the page with `just publish --trip <tripId>`.

### Stays or live statistics are missing

1. Check that the Flink application is running:

   ```bash
   aws kinesisanalyticsv2 describe-application --application-name wos-stream-intelligence \
     --query ApplicationDetail.ApplicationStatus
   ```

2. Look for connector errors in `WosFlinkStack-MsfLogs`.
3. With the application stopped, run `just live-smoke`. It starts the application, checks it for restarts and stops it.

### A deploy passed but the pipeline is broken

Look for `SMOKE SKIPPED` in the workflow log. The smoke test is skipped when one of its variables is missing ([DELIVERY.md](DELIVERY.md)).
