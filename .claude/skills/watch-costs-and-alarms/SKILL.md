---
name: watch-costs-and-alarms
description: Check AWS spend, run the cost report, or investigate CloudWatch alarms, the wos-overview dashboard, budgets, and the dead-letter queue (cost review, billing check, why is spend up, alarm triage, is the pipeline healthy).
---
# Watch costs and alarms

## Read first
- docs/OBSERVABILITY.md: the dashboard, logs, alarms, and what to check for each symptom.
- docs/PRD.md §16: the cost rules and the cost table.

## Commands
```bash
just cost-report    # AWS spend for the last 30 days by stack, with links to the vendor billing pages
aws cloudwatch describe-alarms --state-value ALARM --query 'MetricAlarms[].AlarmName'   # alarms firing now
```
It needs AWS credentials for account 458443189947. Confluent, Neo4j Aura and Anthropic bill separately, so check their consoles too.

The CloudWatch dashboard `wos-overview` shows the state of every alarm, the metrics of each stage, the month's estimated charges against the budget, and the newest error and warning lines of all functions:
https://us-east-1.console.aws.amazon.com/cloudwatch/home?region=us-east-1#dashboards/dashboard/wos-overview

## Alarms and budgets
Every alarm emails the alert address in infra/lib/config.ts through the `CostAlerts` SNS topic. Search for these names in the CloudWatch console:

| Alarm | Stack | Fires when |
|---|---|---|
| `DependencyAlarm` | WosApiStack | The 30-minute check of Kafka, the graph and the Kafka triggers fails twice in an hour, or does not run |
| `DltDepthAlarm` | WosBusStack | The `wos-events-dlt` queue holds a failed message |
| `OffsetLagAlarm` (4) | One per Kafka consumer: archiver, graph-writer, responder, live-publisher | The consumer is more than 1000 messages behind for 30 minutes |
| `RebuildFailureAlarm` | WosWebStack | The live-publisher logs `flush failed`, or a run of it times out, throws or does not start, in 3 of the last 12 five-minute periods |
| `Api5xxAlarm` | WosApiStack | The API returns more than 5 server errors in each 5-minute period for 15 minutes |
| `BillingAlarm` | WosCoreStack | Estimated AWS charges pass $150 |

The `wandering-os-monthly` budget ($60) emails the same address at 50, 80 and 100 percent, and when the forecast passes 100
percent. A cost anomaly monitor emails about unusual spend of $10 or more.

## Gotchas
- The email subscription of the `CostAlerts` topic has to be confirmed before any alarm email arrives.
- Every alarm but `DependencyAlarm` counts missing data as healthy, because the system is idle between trips. `DependencyAlarm` counts a check that did not run as failed, and stays in alarm while Kafka or the graph is switched off.
- A dead-letter message holds the topic, partition and offset of the failed event, and expires after 14 days. Read the event itself from the S3 archive.
- `npm test --workspace infra` checks the cost rules. A new always-on resource needs a row in the PRD §16.1 cost table in the same pull request.
- A new Lambda function or alarm goes on the dashboard, and the synth tests fail until it does. The dashboard holds at most 50 metrics, the free tier's limit. See infra/docs/wos-observability-stack.md.
