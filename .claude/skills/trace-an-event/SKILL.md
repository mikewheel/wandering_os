---
name: trace-an-event
description: Follow one event, one /v1/produce request or one trip through the ledger and the logs of every stage with just trace or the saved Logs Insights query WosTrace (where did my note go, an event missing from the graph or the trip page, did the bot get the job, request id, access log, Logs Insights).
---
# Trace an event

`/v1/produce` stamps its API Gateway request id on every event it sends to Kafka, and each stage logs the event id and request id
of every record it handles. `just trace` prints the event's ledger row and every line in the `Wos` log groups that names it, in
order, with the delay after the API received it and the duration of each Lambda invocation.

## Read first
- docs/OBSERVABILITY.md, "Following one event": the lines and fields of each stage, and what to check for each symptom.
- tools/README.md: the `trace` command and its flags.

## Commands
```bash
just trace <eventId>                # the ledger row and every line that names the event
just trace <eventId> --since 7d     # search from 7 days ago
just trace <requestId>              # every event of one /v1/produce call
just trace <tripId> --since 2h      # every line that names the trip
just trace <eventId> --json         # the ledger row, lines and invocations as JSON
```
It needs AWS credentials for account 458443189947 (`AWS_PROFILE=wandering_os AWS_REGION=us-east-1`). For the ledger row, set
`WOS_LEDGER_TABLE` as GETTING_STARTED §18.1 does; without it the tool reads the logs only.

In the console, the saved Logs Insights query `WosTrace` runs the same search over every function's log group and the API
access log. Open Logs Insights, choose **Queries**, then the **+** beside `WosTrace`, and run `$WosTrace(id = "<eventId>")`
with the quotes. It shows the lines only, without the ledger row or the invocation durations.

## Gotchas
- The request id is the `apigw-requestid` header of the `/v1/produce` response, and `requestId` in the produce log. Events from `just replay` and stays from the Flink job have none.
- The trace adds the API access-log line of the request that each line names in `requestId`, shown as `api-access` with the route and status, such as `POST /v1/produce 202`. A request that API Gateway answered without calling a function has only that line, so trace it by its request id. A `batch` line's `requestIds` cover every request in the Kafka batch, so the trace does not follow them.
- Without `--since`, the search starts 10 minutes before the ledger's `receivedAt`, or 24 hours ago for a request id, a trip id or an event without a ledger row.
- Lambda log groups keep 30 days. For an older event the trace shows the ledger row only.
- The Flink job logs no event ids. A stay is an event of its own, which the graph-writer and the live-publisher log under its id.
- A stage with no line for the event has not received it: check that consumer's Kafka trigger (docs/OBSERVABILITY.md, "Events are accepted but go no further").
- A `batch` line with no `archived`, `processed` or `job processed` line after it means the invocation failed before it finished the event. The note on the `batch` line shows the timeout or error, a `record failed` line in the same log group names the record, and Lambda retries the batch. The graph-writer stores consecutive location fixes together, and `record failed` then names the first of them: any of them can be the cause, and the graph can already hold them.
