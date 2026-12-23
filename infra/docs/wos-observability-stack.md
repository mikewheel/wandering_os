# WosObservabilityStack

The CloudWatch dashboard `wos-overview` and the saved Logs Insights query `WosTrace`. The stack reads the names of functions, log groups and alarms from the other stacks, and no stack reads from it. Source: [lib/observability-stack.ts](../lib/observability-stack.ts).

![The dashboard's rows, the saved query, and the stacks they read from](../../docs/diagrams/stack-observability.svg)

## Resources

| Logical name | Service | Purpose |
| --- | --- | --- |
| `Dashboard` | CloudWatch dashboard `wos-overview` | The state of every alarm and the metrics of every stage, over the last 7 days |
| `TraceQuery` | Logs Insights saved query `WosTrace` | The query `just trace` runs, for the console |

`makeApp()` constructs the stack last. It depends on WosCoreStack, WosBusStack, WosGraphStack, WosMcpStack, WosWebStack, WosApiStack and WosBotStack, which export what it reads. It does not read from WosFlinkStack: the Flink metrics are named by the constant `MSF_APP_NAME`.

## The dashboard

Open it at `https://us-east-1.console.aws.amazon.com/cloudwatch/home?region=us-east-1#dashboards/dashboard/wos-overview`. Metrics use 5-minute periods, and the billing metric 6 hours.

| Row | Widgets |
| --- | --- |
| 1 | The state of all ten alarms |
| 2 | API requests, 4xx and 5xx; API latency p50 and p95, and the time in the function; the produce function's errors, throttles and duration |
| 3 | Lag and errors of the four Kafka consumers, with the lag alarm's threshold; the dead-letter queue; the graph-writer's p95 write time and delay, from its `processed` lines without replays |
| 4 | Errors of the other nine functions; p95 duration of the consumers and the publisher; concurrent executions and throttles across the account |
| 5 | The MCP function URL; requests the WAF allowed and blocked; CloudFront requests and 5xx rate |
| 6 | Flink KPUs and restarts (`numRestarts`), which are above zero only while a live trip runs; the ledger's read and write units; estimated AWS charges against the budget and the billing alarm |
| 7 | The 50 newest errors and warnings of all functions, with [the lines of failed runs](../../docs/OBSERVABILITY.md#lines-of-a-failed-run), which carry no level |

- The labels are the component names of the log lines, such as `graph-writer`.
- The write time is the time per event: `tookMs` divided by `runSize`, because location fixes that the graph-writer stores in one transaction each carry the time of the whole transaction. [OBSERVABILITY.md](../../docs/OBSERVABILITY.md#how-fast-the-graph-writer-stores-events) has a query for the mean.
- CloudFront publishes its metrics in `us-east-1` with the dimension `Region: Global`, which the metric methods of `Distribution` leave out, so the stack names both.
- The WAF metrics use the web ACL's name, which CloudFormation generates. WosWebStack exposes it as `webAclName`.
- The log widgets run Logs Insights queries when the dashboard loads, at $0.005 per GB scanned.

## The saved query

`WosTrace` holds the query that `just trace` runs, with the parameter `{{id}}` in place of the id. Both read its text from [tools/src/trace-query.ts](../../tools/src/trace-query.ts). The console has no `SOURCE` command, so the definition lists the log groups: every function's and the API access log.

In the console, open Logs Insights, choose **Queries**, then the **+** beside `WosTrace`, and run it with the id in double quotes:

```text
$WosTrace(id = "30135593-5f8a-4c51-9d2e-7b6a1c0e4f21")
```

The console inserts the value as written, so the quotes are part of it. The default value, `"<eventId>"`, matches nothing. Running a saved query needs `logs:StartQuery` and `logs:DescribeQueryDefinitions`.

## Adding a function or an alarm

The synth tests fail when a project function or an alarm is missing from the dashboard.

1. Expose the function or alarm as a public member of its stack.
2. Add it to this stack: a Kafka consumer to `consumers` and any other function to `others`, which also adds its log group to the saved query and the errors widget; an alarm to `alarms`.
3. Run `npm test --workspace infra`.

## The 50-metric limit

The CloudWatch free tier covers three dashboards of up to 50 metrics each, shared by every account in the AWS organization, and each dashboard beyond them costs $3 a month. AWS does not document how it counts the metrics, so the synth test counts every metric entry of every widget, the strictest reading, and fails above 50. The alarm widget and the log widgets hold no metric entries.

## Removing a function or an alarm

While the dashboard reads a resource, CloudFormation refuses to delete or replace it: "Export … cannot be deleted as it is in use by WosObservabilityStack". The deploy of the producing stack rolls back, and nothing is lost. Changes to code, memory, timeouts or thresholds are unaffected. Removing or renaming such a resource takes two deploys:

1. Remove it from this stack, and keep the value exported from its own stack with `this.exportValue(...)`. Deploy.
2. Remove the resource and the `exportValue` call. Deploy.

## Deleting the stack

The stack holds only the dashboard and the saved query. To take it away, delete it before deploying code without it:

```sh
aws cloudformation delete-stack --stack-name WosObservabilityStack
```

`cdk deploy --all` leaves a stack that has left the app in place. While it exists, its imports keep the other stacks from dropping their exports.
