---
name: live-trip-mode
description: Start or stop the paid Flink stream job around a live trip with just live-up / live-down (stays, live stats, savepoints, ~$5.30/day while running).
---
# Live-trip mode

The Managed Service for Apache Flink ("Managed Flink") application `wos-stream-intelligence`
computes stays (detected dwell periods) and per-minute live stats from
`wos.events.v1` onto `wos.derived.v1`. Managed Flink bills while RUNNING (~$5.30/day,
2-KPU minimum) so the app is stopped by default and bracketed around each trip.

## Read first
- flink/README.md — "How it deploys and runs in production", "Configuration", and especially Known issues (the SASL placeholder).
- tools/README.md — "live-up and live-down" section.

## Commands
```bash
just live-up      # start, restoring from the latest snapshot; waits for RUNNING
just live-down    # graceful stop WITH savepoint → back to $0/day
```
AWS credentials for account 458443189947; region defaults to us-east-1 (`AWS_REGION` honored); app name from `WOS_MSF_APP` (default `wos-stream-intelligence`). Both scripts are idempotent — they exit early if already in the target state.

## Gotchas
- **Blocking known issue (verified July 2026):** the deployed app's `wos.flink` runtime properties still hold the `set-after-confluent-signup` SASL placeholders, so `live-up` today starts — and bills for — a job that cannot authenticate to Confluent. The fix is PR #44 (open as of July 6, 2026): the job reads the credentials from the WosBusStack Confluent secret at startup, and `live-up` gains a preflight that refuses to start while placeholders remain. Until it merges, fix by hand while the app is READY via `aws kinesisanalyticsv2 update-application` — the update replaces the property group wholesale, so supply all six keys (see flink/README.md Known issues).
- Until PR #44 lands, any WosFlinkStack deploy that modifies the application resource reapplies the placeholders — recheck after infra changes.
- `live-down` takes a savepoint first, so the next `live-up` resumes state (distance totals, half-open stay clusters) instead of reprocessing the topic.
- A new JAR (CI uploads on merge touching `flink/**`) takes effect only at the next start.
- No Flink alarms exist — a failing job is silent. Check the `MsfLogs` CloudWatch group.
