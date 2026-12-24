# Observability

Logs, metrics and alarms are in CloudWatch, in the project account (us-east-1). The dashboard `wos-overview` shows them on one page. To check the whole pipeline at once, run `just bootstrap-smoke`.

![What emits logs and metrics, and where alarms and budgets send them](diagrams/observability.svg)

## Dashboard

The CloudWatch dashboard [`wos-overview`](https://us-east-1.console.aws.amazon.com/cloudwatch/home?region=us-east-1#dashboards/dashboard/wos-overview) shows the last 7 days of the pipeline:

| Row | Shows |
|---|---|
| Alarms | The state of every alarm |
| API | Requests, 4xx and 5xx; latency, and the time in the function; the produce function's errors, throttles and duration |
| Kafka consumers | Lag of the archiver, graph-writer, responder and live-publisher against the alarm threshold; their errors; the dead-letter queue; the graph-writer's p95 write time per event, and its delay |
| Other functions | Errors of the other functions; p95 duration of the Kafka consumers and the publisher; concurrent executions and throttles across the account |
| Edge | The MCP function URL; requests the WAF allowed and blocked; CloudFront requests and 5xx rate |
| Flink, ledger and spend | Flink KPUs and restarts; the ledger's capacity units; estimated AWS charges against the budget and the billing alarm |
| Errors and warnings | The 50 newest error and warning lines of all functions, with [the lines of a run that failed as a whole](#lines-of-a-failed-run) |

WosObservabilityStack defines it, together with the saved query [`WosTrace`](#following-one-event) ([stack page](../infra/docs/wos-observability-stack.md)). The two log widgets run Logs Insights queries each time the dashboard loads, at $0.005 per GB scanned.

## Logs

Every Lambda writes one JSON object per line through [`createLogger(component)`](../services/shared/src/logger.ts):

```json
{"level":"info","component":"graph-writer","msg":"processed","time":"2026-07-05T18:22:11.482Z","eventId":"7f7fdb2e-…","seq":"01KD…","type":"note","tripId":"…","topic":"wos.events.v1","partition":3,"offset":1234,"lagMs":3091,"tookMs":318,"requestId":"Ix2rChLRIAMEZIw=","outcome":"graphed"}
```

CloudFormation adds a random suffix to each log group name, so search by prefix.

| Component | Log group prefix | Messages to look for |
|---|---|---|
| `produce` | `WosApiStack-ProduceLogs` | `request`, `accepted` (one per event), `batch accepted`, `rejected`, `attachment promoted`, `attachment upload missing`, `staged upload not deleted`, `produce failed` |
| `uploads` | `WosApiStack-UploadsLogs` | `upload link issued`, `uploads failed` |
| `consume` | `WosApiStack-ConsumeLogs` | `consume failed` |
| `zones` | `WosApiStack-ZonesLogs` | `zones replaced`, `zones failed` |
| `trips` | `WosApiStack-TripsLogs` | `publish triggered`, with `holdReleased: true` when it released a held trip; `publish debounced`, `hidden`, `trips failed`; `archived envelope unreadable`, a warning that an event with an edited text was answered without its place |
| `live` | `WosApiStack-LiveLogs` | `live start requested`, `live stop requested`, `live failed` |
| `dependencies` | `WosApiStack-DependencyCheckLogs` | `dependencies ok`, or an error naming what failed |
| `archiver` | `WosBusStack-ArchiverLogs` | `archived` |
| `graph-writer` | `WosGraphStack-GraphWriterLogs` | `processed`, with `outcome` `graphed`, `duplicate`, or `ignored` for an event that was deleted, answers a deleted question or belongs to a deleted trip, and `runSize` for [location fixes stored together](../services/graph-writer/README.md#runs-of-location-fixes); `replies removed`, with the `replyIds`, when the delete of a question to `@bot` removes its replies; `trip_delete forwarded`, when it sends a `trip_delete` to the live-publisher before it writes the batch, and `trip removed`, with the number of graph nodes removed (`nodes`), once it has removed the trip; `revision forwarded`, after a `record failed`, when it sends an edit or delete of that batch to the live-publisher without having written it |
| `live-publisher` | `WosWebStack-LivePublisherLogs` | `regenerated`, `debounced`, `hidden`, `held`, `deleted`, `waiting for trip_start`, `rebuild left pending`, `built from the archive, will be built again`, `flush failed`; `primary trip source lacks archived events — falling back to the S3 archive`, a warning that the graph answers again after an outage and lacks `missing` events of the trip, and `primary stray source lacks archived events — falling back to the S3 archive` for the homepage map. `trigger` is `kafka` for a rebuild started by a batch of events and `schedule` for one started by the one-minute schedule |
| `publisher` | `WosWebStack-PublisherLogs` | `published`, `asset publish failed`, `media publish failed`, `media refusal not recorded`, `video poster failed`, `stale media removed`; `media refused earlier` (info) for a voice note or video that an earlier publish refused; `conditional write lost a race`, with the `key`, when another writer changed `trips/index.json` or `atlas/data.json` first and the write is tried again; `primary trip source failed — falling back to the S3 archive`, a warning that the graph did not answer or does not have the trip, and `primary stray source failed — falling back to the S3 archive` for the homepage map; `hidden`, `held` or `deleted` for a trip it took down instead of publishing. The live-publisher writes the same lines to its own log group |
| `responder` | `WosBotStack-ResponderLogs` | `anthropic sign-in confirmed` or `anthropic sign-in failed` from the sign-in check, and `anthropic sign-in failed` from a job that failed on the sign-in; `job processed`, with `outcome` `replied`, `interviewed`, `no_gaps`, `capped`, `skipped_deleted` for a question deleted before its turn, or another `skipped_…` |
| `mcp` | `WosMcpStack-McpLogs` | `mcp request`, `tool failed`, `query_graph rejected`; `no visible-trip list; every trip withheld`, a warning that a server for a friend or an anonymous caller has no list of the trips it may show |
| Flink | `WosFlinkStack-MsfLogs` | Framework messages: job lifecycle, checkpoints, connector errors |
| `api-access` | `WosApiStack-HttpAccessLogs` | API Gateway's access log: one JSON line per request with `requestId`, `routeKey`, `path`, `status`, the latencies and `lambdaRequestId`, the `@requestId` of the invocation that served it. It holds no IP address, user agent or query string ([fields](../infra/docs/wos-api-stack.md#access-log)) |

Lambda logs and the access log are kept for 30 days, and Flink logs for 14.

The archiver, graph-writer, responder and live-publisher also log `batch` before they work on a Kafka batch, and the first three log `record failed` before they rethrow. [Following one event](#following-one-event) lists their fields.

The first request to Kafka in each container of `produce`, `graph-writer` and `dependencies` also logs a `TimeoutNegativeWarning`, which Lambda tags `ERROR`. It is harmless: kafkajs sets a timer with a negative delay, and Node runs it after 1 ms.

```bash
# Follow one component (AWS CLI v2)
GROUP=$(aws logs describe-log-groups --log-group-name-prefix WosGraphStack-GraphWriterLogs \
  --query 'logGroups[0].logGroupName' --output text)
aws logs tail "$GROUP" --follow

# The last ten minutes of it (AWS CLI v1, which has no `logs tail`)
aws logs filter-log-events --log-group-name "$GROUP" \
  --start-time $(( ($(date +%s) - 600) * 1000 )) --query 'events[].message' --output text
```

To follow one event through the system, run `just trace <eventId>`.

### Lines of a failed run

A run that fails as a whole leaves no JSON line of the function. Lambda or the Node.js runtime writes one instead, without a `level`:

| Line | The run |
|---|---|
| `Task timed out` | used its whole time limit |
| `Invoke Error` | threw. The line holds the error |
| `Init Error` (Node.js 26), `Uncaught Exception` (Node.js 22) | did not start, because a module failed to load. The line holds the error |
| `Runtime exited` | ended with its process, by an unhandled promise rejection or for want of memory (`signal: killed`) |

## Following one event

[`just trace <eventId>`](../tools/README.md#trace) prints the event's ledger row, then every line in the `Wos` log groups that names the event, in order, with the delay after the API received it and the duration of each Lambda invocation. It also takes the API Gateway request id of a `/v1/produce` call, which every stage logs as `requestId`, or a trip id. The request that a line names in `requestId`, such as the `/v1/produce` call that sent the event, adds its line from the access log, shown as `api-access` with its route and status, such as `POST /v1/produce 202`. A `batch` line's `requestIds` list every request in the Kafka batch and add none.

In the console, the saved Logs Insights query `WosTrace` runs the same search over every function's log group and the access log. Open Logs Insights, choose **Queries**, then the **+** beside `WosTrace`, and give the id in double quotes: `$WosTrace(id = "<eventId>")`.

| Component | Lines | Fields |
|---|---|---|
| `produce` | `request` before it writes anything; one `accepted` per event; `rejected` for a `400`, `409`, `413` or `415`; `produce failed` for a `500` | `requestId` on every line. `eventIds` on `request`, `rejected` and `produce failed`. `accepted` has `eventId`, `type`, `tripId`, `seq`, `duplicate`, `produced` (sent to Kafka by this request), and `targetEventId` for an edit or delete or `replyTo` for a bot reply. `rejected` has `status` and `reason`, the message the app shows |
| `archiver`, `graph-writer`, `responder`, `live-publisher` | `batch`, before the first record | `count`, `eventIds`, `spans` (one `topic/partition:first-last` per partition), and `requestIds` and `replay: true` when a record carries those headers |
| `archiver` | `archived` per record | Record fields, `key` |
| `graph-writer` | `trip_delete forwarded` per `trip_delete`, before the batch is written; `processed` per record; `revision forwarded` per edit or delete that a failed batch left unwritten | Record fields; `outcome` on `processed`, and `runSize`, the number of fixes stored in the same transaction, when there are several |
| `responder` | `job processed` per job | Record fields, `outcome`, `replyEventId` |
| `archiver`, `graph-writer`, `responder` | `record failed`, before the handler rethrows | Record fields, `err`. [Location fixes stored together](../services/graph-writer/README.md#runs-of-location-fixes) also fail together: the line names the first of them, any of them can be the cause, and the graph can already hold them |

The record fields come from `recordFields` in [services/shared](../services/shared/README.md#logging):

| Field | Meaning |
|---|---|
| `eventId`, `seq`, `type`, `tripId` | The event. For a record that fails validation they are read from the record value when it has them |
| `topic`, `partition`, `offset` | The record's place in Kafka |
| `lagMs` | Time since the record was written to Kafka |
| `tookMs` | Time the handler spent on the record. On a graph-writer line with `runSize`, the time of the whole run |
| `requestId` | API Gateway request id of the `/v1/produce` call that accepted the event, from the record's `wos-request-id` header. The graph-writer copies the header to `wos.graphed.v1` and to bot jobs. Replayed records and the Flink job's stays have none |
| `replay` | `true` for a record that `just replay` sent |

In `anthropic sign-in failed`, `requestId` is the id of the STS or Anthropic request that failed.

The lines hold ids, types, counts, sizes, Kafka positions and timings. Tokens, request bodies, coordinates, device metadata, IP addresses and user agents stay out of them; a test in [services/api](../services/api/test/produce.test.ts) fails when a produce line holds one.

## How fast the graph-writer stores events

Run this in Logs Insights on the graph-writer's log group. Location fixes [stored together](../services/graph-writer/README.md#runs-of-location-fixes) share one `tookMs`, which the query divides by `runSize`:

```
filter msg = "processed" and outcome = "graphed"
| stats count(*) as events, sum(tookMs / coalesce(runSize, 1)) / count(*) as msPerEvent, max(runSize) as largestRun by bin(5m)
```

`by type` in place of `by bin(5m)` gives each event type a row of its own. For a short trip, `just trace <tripId> --since 1h` prints each `processed` line with its `tookMs` and, for fixes stored together, their `runSize`. It stops at 1,000 log lines, about three per event ([trace](../tools/README.md#trace)).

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
| `RebuildFailureAlarm` | WosWebStack | The live-publisher logged `flush failed`, or a run of it [failed as a whole](#lines-of-a-failed-run), in 3 of the last 12 five-minute periods | A trip page or the homepage map keeps failing to rebuild, or live-publisher runs keep timing out, throwing or failing to start |
| `PublishFailureAlarm` | WosWebStack | Lambda dropped a publish after three failed runs | [A publish has no effect](#a-publish-has-no-effect): one that the website or the app asked for did not happen |
| `Api5xxAlarm` | WosApiStack | More than 5 server errors in each of three 5-minute periods | Uploads are failing |
| `BillingAlarm` | WosCoreStack | Estimated AWS charges exceed $150 | Spend is far above normal |

Each alarm emails `alertEmail` through the SNS topic `CostAlerts`, and the [dashboard](#dashboard) shows the state of all of them.

The other alarms treat missing data as healthy, because the pipeline is idle between trips. A consumer that cannot connect to Kafka reports no lag, so `DependencyAlarm` is the one that shows an outage. It stays in the alarm state while Kafka or the graph is deliberately switched off, and emails once.

```bash
aws cloudwatch describe-alarms --state-value ALARM --query 'MetricAlarms[].AlarmName'
```

`RebuildFailureAlarm` reads a metric filter on the live-publisher's log group, which counts `flush failed` and [the lines of a failed run](#lines-of-a-failed-run). A tick drops a failed run, with no message in `wos-events-dlt`, so these lines are the only record of it.

- One failure that the next attempt repairs, or many pages failing in one tick, fills one five-minute period and sends nothing.
- A page that keeps failing is attempted again after about 5 and 11 minutes, so the alarm fires about 15 minutes after its first failure. Kafka batches that keep timing out raise it in the same time, before their record reaches `wos-events-dlt`.
- It returns to OK about an hour after the failures become sparse, which happens while a failing page's attempts are hours apart. The page's ledger marker shows whether it is still pending.
- A function that does not start, such as after a deploy with a broken bundle, fails every run, so the alarm fires within about 15 minutes. [Scheduled rebuilds keep failing](#scheduled-rebuilds-keep-failing) shows how to find the lines.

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
3. For events missing from the graph, run `just replay` ([GETTING_STARTED.md](GETTING_STARTED.md) §18.5). For a live-publisher record, rebuild the trip's page, as in [A held trip has no page after it ended](#a-held-trip-has-no-page-after-it-ended).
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

   The upload of a file over 4 MiB goes from the phone straight to S3, so no API log records how it ends. The app records it instead:

   | Last error | Meaning |
   |---|---|
   | `S3 refused the upload (HTTP 403) — will retry with a new link` | S3 refused the PUT with 403. Usually the link is more than an hour old or the credentials that signed it expired, and the next attempt's new link clears it. A 403 on every attempt points at `UploadsFn`'s `s3:PutObject` grant on `uploads/*`, which every link it signs depends on |
   | `Upload failed with HTTP <status> — will retry` | S3 answered the PUT with another status |
   | `Interrupted — will retry` | The app stopped while the event was sending, for example after a force quit, and the next launch marked the event failed. The next attempt sends it again, and a file upload that iOS kept going in the background turns it back to sending |
   | `Upload stopped — will retry` | iOS reported the upload cancelled while the event was sending, though the owner did not tap "Cancel upload". The next attempt starts the upload again from the first byte |
   | `Upload cancelled` | The owner tapped "Cancel upload". Send uploads the file again. A file of up to 4 MiB travels in the same request as its event, so the API may have accepted both before the cancel; `just trace <eventId>` shows whether it did |
   | A network error, such as `The Internet connection appears to be offline.` | The upload stopped on the phone's side and starts again after the backoff |

2. Call `/v1/health` and read `dependencies`.
3. Look for `rejected` or `produce failed` in the `produce` log, or `uploads failed` in the `uploads` log. `rejected` repeats the status and message the app shows. The `err` field of the other two names the failing dependency: Kafka, S3, DynamoDB or SSM.
4. For an attachment sent through an upload link, follow its event id through both logs: `upload link issued`, then `attachment promoted` once the file is at its permanent key. `attachment upload missing` is logged with each 409 `upload_missing`. `staged upload not deleted` is harmless, because the lifecycle rule removes the leftover copy.

### Events are accepted but go no further

1. Run `just trace <eventId>`. The ledger row's missing field names the stage that stopped, and the last line shows how far the event got, with any timeout or crash of that invocation.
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
2. With no such lines, look for `anthropic sign-in failed`. A container confirms its sign-in to Anthropic before it parses its first job, and a failed check fails the batch before it reserves a reply. The access token is renewed about every 10 minutes during a model call, and a renewal that fails there spends one of the day's replies on that job; the container then runs the check before its next batch, so the retries spend none. The line's `step` names the request that failed, and `action` what to check. Anthropic answers every refused token exchange with "Authentication failed" and gives the reason in the Console, under [Workload identity → History](https://platform.claude.com/keys/workload-identity?tab=history). To run the check again without spending a reply, invoke the responder with an empty batch:

   ```bash
   FN=$(aws lambda list-functions \
     --query "Functions[?starts_with(FunctionName,'WosBotStack-ResponderFn')].FunctionName" --output text)
   aws lambda invoke --function-name "$FN" --cli-binary-format raw-in-base64-out \
     --payload '{"records":{}}' /dev/stdout
   ```

   A container that has passed the check skips it until a job fails on the sign-in, and logs only the `batch` line. The first invocation after a deploy starts a new container. AWS CLI v1 takes the payload without `--cli-binary-format raw-in-base64-out`.
3. With neither, run `just trace <eventId>` for the `@bot` note. A graph-writer `processed` line with `outcome: "graphed"` means the job went to `wos.bot.jobs.v1`, and a responder `batch` line naming the note means the job arrived.
4. Check that `just list-tokens` shows a `responder` entry.

### A trip page is out of date

1. Read the `live-publisher` log.

   | Message | Meaning |
   |---|---|
   | `debounced` | The last rebuild was under 45 seconds ago. The trip is marked pending, and `regenerated` with `trigger: "schedule"` follows within about two minutes |
   | `hidden` | The trip was unpublished |
   | `held` | The trip started with "Publish while live" off and has not ended. The `trip_end` batch publishes it. When that batch fails, see [A held trip has no page after it ended](#a-held-trip-has-no-page-after-it-ended) |
   | `deleted` | A `trip_delete` removed the trip. Its page stays down, and `POST /v1/trips/<tripId>/publish` answers `410` |
   | `waiting for trip_start` | The trip has no page, and its `trip_start` has not reached the server. The `trip_start` batch builds the first page with every event before it. Look for the `trip_start` in the app's Outbox |
   | `rebuild left pending` | Two rebuilds of the page overlapped. The schedule rebuilds it again, usually within two minutes and at most about six |
   | `built from the archive, will be built again` | The page comes from the archive and can lack recent events. The warning before the line gives the reason: `primary trip source failed …`, with the error of the graph in `err`, or `primary trip source lacks archived events …` when the graph and the archive each lack events of the other. The schedule builds the page again within about two minutes, or after `retryAt` if the line has one. While the graph fails, the attempts move apart, up to six hours. `/v1/health` shows whether the graph is reachable |
   | `primary trip source lacks archived events — falling back to the S3 archive` | The graph answers again after an outage and lacks `missing` events of the trip. The page has them, from the archive. After an outage of up to about ten minutes the graph-writer still adds them. After a longer one, [replay the trip](GETTING_STARTED.md#185-fill-gaps-in-the-graph), because its next event rebuilds the page from the graph, without them |
   | `flush failed` | A scheduled rebuild threw; see [Scheduled rebuilds keep failing](#scheduled-rebuilds-keep-failing) |
   | [The lines of a failed run](#lines-of-a-failed-run) | For a tick, see [Scheduled rebuilds keep failing](#scheduled-rebuilds-keep-failing). A Kafka batch that keeps failing also leaves a record in the [dead-letter queue](#dead-letter-queue) |

2. With no such lines, check that the graph-writer logged `processed` for the event. The live-publisher sees an event only after the graph-writer has stored it. Two kinds of record come sooner: a `trip_delete`, which the graph-writer sends before it writes the batch and logs as `trip_delete forwarded`, and an edit or delete whose batch it could not write, which it logs as `revision forwarded`.
3. Read the ledger row `pk=TRIP#<tripId>`, `sk=PUBLISH`. `lastPublishedAt` is the last rebuild, `pendingSince` is set while a rebuild is due, `retryAt` is the earliest time of the next scheduled attempt, and `fromArchive` means that the page waits for the graph.
4. Read the row `sk=STATE` of the same trip. `deletedAt` means a `trip_delete` removed the trip. `visibility: hidden` without it means the trip was unpublished. `publishWhileLive: false` with neither `endedAt` nor `holdReleasedAt` means it is held until it ends, and `POST /v1/trips/<tripId>/publish` releases it.
5. Allow for caching: CloudFront keeps `data.json` for 30 seconds and images for up to a year.
6. Rebuild the page with `just publish --trip <tripId>`.

### A held trip has no page after it ended

A trip held until it ends gets its first page from the live-publisher's `trip_end` batch, which encodes every photo of the trip. A batch that throws or times out is retried by Lambda up to 10 times. Each attempt counts toward `RebuildFailureAlarm`. After the last retry, Lambda writes a record naming the batch to `wos-events-dlt`, which raises `DltDepthAlarm`, and moves on. No later event rebuilds the page, so the trip stays unpublished.

1. Find the cause. `just trace <tripId>` shows the batch with its `Task timed out` or `Invoke Error` lines, and `/v1/health` shows whether the graph is reachable.
2. Fix the cause, then publish the trip with `POST /v1/trips/<tripId>/publish`. On the site, open the trip's page in owner mode and press **Re-publish**, or call the API with the owner token:

   ```bash
   curl -X POST -H "Authorization: Bearer <owner token>" \
     https://api.travel.michaelwheeler.ai/v1/trips/<tripId>/publish
   ```

   The route invokes the final-pass publisher, which has five minutes to build the whole page and encode every photo again. `published` in the `publisher` log confirms it.
3. For a trip with too many photos to encode in five minutes, `Task timed out` appears in the `publisher` log instead. Run `just publish --trip <tripId>`, which has no time limit and skips photos already in the blog bucket.
4. Purge `wos-events-dlt` to clear `DltDepthAlarm`.

### A publish has no effect

**Re-publish** on the site, and the release of a held trip, start the final-pass publisher and answer at once. When its run fails, Lambda runs it again after one minute and once more two minutes later. Then it drops the publish, which raises `PublishFailureAlarm`.

1. List the failed runs of the last hour:

   ```bash
   GROUP=$(aws logs describe-log-groups --log-group-name-prefix WosWebStack-PublisherLogs \
     --query 'logGroups[0].logGroupName' --output text)
   aws logs filter-log-events --log-group-name "$GROUP" \
     --start-time $(( ($(date +%s) - 3600) * 1000 )) \
     --filter-pattern '?"Task timed out" ?"Invoke Error" ?"Init Error" ?"Uncaught Exception" ?"Runtime exited"' \
     --query 'events[].message' --output text
   ```

   [Lines of a failed run](#lines-of-a-failed-run) explains each one.
2. Fix the cause. A trip with too many photos to encode in five minutes logs `Task timed out`. Publish it with `just publish --trip <tripId>`, which has no time limit.
3. Press **Re-publish** again. Nothing but an edit or a delete rebuilds the page of an ended trip otherwise.

A publish succeeds while the graph does not answer. It builds the page from the archive, which can lack recent events, and logs `primary trip source failed — falling back to the S3 archive`. Once `/v1/health` shows the graph as reachable:

- After an outage of up to about ten minutes, press **Re-publish** again.
- After a longer one, run `just replay --trip <tripId>` ([GETTING_STARTED §18.5](GETTING_STARTED.md#185-fill-gaps-in-the-graph)). The graph lacks the events that arrived meanwhile, so **Re-publish** would drop them from the page. The replay adds them to the graph and rebuilds the page.

### Scheduled rebuilds keep failing

Every minute the schedule invokes the live-publisher, which rebuilds the pages marked pending. A run with nothing to do logs only Lambda's own `START`, `END` and `REPORT` lines. A rebuild that throws logs `flush failed` with `tripId`, or `page: "atlas"` for the homepage map, and the schedule tries again at doubling intervals, up to six hours apart. The published page stays as it was. `RebuildFailureAlarm` fires when such lines, or [those of a failed run](#lines-of-a-failed-run), appear in 3 of 12 five-minute periods.

1. List the failures of the last day:

   ```bash
   GROUP=$(aws logs describe-log-groups --log-group-name-prefix WosWebStack-LivePublisherLogs \
     --query 'logGroups[0].logGroupName' --output text)
   aws logs filter-log-events --log-group-name "$GROUP" \
     --start-time $(( ($(date +%s) - 86400) * 1000 )) \
     --filter-pattern '?"flush failed" ?"Task timed out" ?"Invoke Error" ?"Init Error" ?"Uncaught Exception" ?"Runtime exited"' \
     --query 'events[].message' --output text
   ```

   | Line | Written by | Failure |
   |---|---|---|
   | `flush failed` | The function | The rebuild of one page threw. `err` holds the error, and the tick went on to the next page |
   | `Invoke Error` | Lambda | The run threw outside a page's rebuild, and the function logged nothing about it: the query for pending pages, a marker read or a claim failed, or the function could not read its secrets. The line holds the error. The pages the run did not reach wait for a run that succeeds. A Kafka batch that threw writes the same line, and a batch that keeps failing also leaves a record in `wos-events-dlt` |
   | `Task timed out` | Lambda | The run used its five minutes, usually on the `trip_end` batch of a held trip with hundreds of photos. Photos already in the blog bucket are skipped, so the retried batch resumes where the run stopped |
   | `Init Error`, `Uncaught Exception` | Lambda | The function does not start, so no page rebuilds. After a deploy, [roll it back](DELIVERY.md#5-rollback) |
   | `Runtime exited` | Lambda | The process ended during the run. `signal: killed` means that it needed more than its 1536 MB |

2. For a `flush failed` line, read the marker of its page: the ledger row `pk=TRIP#<tripId>` or `pk=ATLAS`, with `sk=PUBLISH`. `pendingSince` is when the page fell behind, and `retryAt` is the earliest next attempt.
3. Fix the cause. `/v1/health` shows whether the graph is reachable.
4. Rebuild the page now with `just publish --trip <tripId>`, or `just publish --atlas` for the homepage map. The next scheduled attempt rewrites the same files, and clears the mark if the graph answers.

To have the schedule try again within a minute, remove `retryAt` from the marker. To give up on a page that cannot be rebuilt, remove the mark:

```bash
aws dynamodb update-item --table-name "$WOS_LEDGER_TABLE" \
  --key '{"pk":{"S":"TRIP#<tripId>"},"sk":{"S":"PUBLISH"}}' \
  --update-expression 'REMOVE pendingSince, retryAt, gsi1pk, gsi1sk'
```

To run the schedule's work by hand:

```bash
FN=$(aws lambda list-functions \
  --query "Functions[?starts_with(FunctionName,'WosWebStack-LivePublisherFn')].FunctionName" --output text)
aws lambda invoke --function-name "$FN" --cli-binary-format raw-in-base64-out \
  --payload '{"wos":"flush-pending"}' /dev/stdout
```

### A voice note or video has no player

A card shows the caption without a player when the publisher could not publish the event's file.

1. Find the lines for the event in the log of the function that rebuilt the page: `WosWebStack-LivePublisherLogs` during a trip and for events outside a trip, `WosWebStack-PublisherLogs` after a publish from the phone. `just publish` prints its warnings in the terminal. A file the cleaner refused logs the warning `media publish failed` once, at the publish that refused it, and `media refused earlier` at info level after that, so search the 30 days the logs keep.

   ```bash
   GROUP=$(aws logs describe-log-groups --log-group-name-prefix WosWebStack-LivePublisherLogs \
     --query 'logGroups[0].logGroupName' --output text)
   aws logs filter-log-events --log-group-name "$GROUP" \
     --start-time $(( ($(date +%s) - 30 * 86400) * 1000 )) \
     --filter-pattern '"media" "<eventId>"' \
     --query 'events[].message' --output text
   ```

2. `err` holds the reason. The [publisher README](../services/publisher/README.md#voice-notes-and-videos) lists each reason and what to do about it. When only `media refused earlier` lines are left, the README also says how to read the file again and log the reason.
3. Without a warning, check that the event in `data.json` has `media`, and allow for caching: CloudFront keeps `data.json` for 30 seconds.

### Stays or live statistics are missing

1. Check that the Flink application is running:

   ```bash
   aws kinesisanalyticsv2 describe-application --application-name wos-stream-intelligence \
     --query ApplicationDetail.ApplicationStatus
   ```

2. Look for connector errors in `WosFlinkStack-MsfLogs`.
3. With the application stopped, run `just live-smoke`. It starts the application, checks it for restarts and stops it.
4. A stay also goes when an event with coordinates captured during it is deleted. The deleted event's ledger row, `pk=REV#<tripId>`, `sk=<eventId>`, holds its capture time as `fixT`, which is null or missing for an event captured without coordinates. The graph-writer logs each removal as `stays removed`, with the ids of the stays (`stayIds`), the event that removed them (`eventId`) and the matching `fixT`, and logs a stay that arrives after the delete as `processed` with `outcome: ignored`.

### A deploy passed but the pipeline is broken

Look for `SMOKE SKIPPED` in the workflow log. The smoke test is skipped when one of its variables is missing ([DELIVERY.md](DELIVERY.md)).
