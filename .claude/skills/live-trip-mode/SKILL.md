---
name: live-trip-mode
description: Start or stop the paid Flink stream job around a live trip with just live-up / live-down (stays, live stats, savepoints, ~$5.30/day while running).
---
# Live-trip mode

The `wos-stream-intelligence` application on AWS Managed Service for Apache Flink detects stays (periods spent in one place) and computes live trip
stats. It bills about $5.30 per day while running, so start it for a trip and stop it afterwards.

## Read first
- flink/README.md: what the job computes and how it is configured.

## Commands
```bash
just live-up      # start from the latest savepoint, wait for RUNNING
just live-down    # take a savepoint and stop
just live-smoke   # start, check health, stop (a few cents)
```
They need AWS credentials for account 458443189947. `AWS_REGION` defaults to us-east-1 and `WOS_MSF_APP` to `wos-stream-intelligence`. From the
phone, use Settings → Live mode in the app.

## Gotchas
- Starting and stopping takes a few minutes. Nothing stops the job automatically, so it runs and bills until you stop it.
- `live-up` refuses to start without real Confluent credentials. If it reports that the secret holds its placeholder, run `just bootstrap-secrets`. If it reports placeholder SASL properties, dispatch `backend-deploy.yml` and then `flink-deploy.yml`.
- `live-up` after `live-down` continues from the savepoint, including distance totals and open stays.
- A new JAR takes effect at the next `live-up`.
- The job has no CloudWatch alarm. To check on it, read the log group that WosFlinkStack creates (construct `MsfLogs`).
