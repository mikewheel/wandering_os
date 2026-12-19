---
name: watch-costs-and-alarms
description: Check AWS spend, run the cost report, or investigate CloudWatch alarms, budgets, and the dead-letter queue (cost review, billing check, why is spend up, alarm triage).
---
# Watch costs and alarms

## Read first
- docs/OBSERVABILITY.md: logs, alarms, and what to check for each symptom.
- docs/PRD.md §16: the cost rules and the cost table.

## Commands
```bash
just cost-report    # AWS spend for the last 30 days by stack, with links to the vendor billing pages
```
It needs AWS credentials for account 458443189947. Confluent, Neo4j Aura and Anthropic bill separately, so check their consoles too.

## Alarms and budgets
Search for these names in the CloudWatch console:

| Alarm | Stack | Fires when |
|---|---|---|
| `DltDepthAlarm` | WosBusStack | The `wos-events-dlt` queue holds a failed message |
| `OffsetLagAlarm` (4) | One per Kafka consumer: archiver, graph-writer, responder, live-publisher | The consumer is more than 1000 messages behind for 30 minutes |
| `Api5xxAlarm` | WosApiStack | The API returns more than 5 server errors in each 5-minute period for 15 minutes |
| `BillingAlarm` | WosCoreStack | Estimated AWS charges pass $150 |

The `wandering-os-monthly` budget ($60) emails the alert address in infra/lib/config.ts at 50, 80 and 100 percent, and when the forecast passes 100
percent. A cost anomaly monitor emails about unusual spend of $10 or more.

## Gotchas
- Only `BillingAlarm` sends a notification. It goes through the `CostAlerts` SNS topic, whose email subscription has to be confirmed first. Look at the others in the console.
- Missing data counts as healthy, because the system is idle between trips.
- A dead-letter message holds the topic, partition and offset of the failed event, and expires after 14 days. Read the event itself from the S3 archive.
- `npm test --workspace infra` checks the cost rules. A new always-on resource needs a row in the PRD §16.1 cost table in the same pull request.
