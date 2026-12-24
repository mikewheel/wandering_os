---
name: replay-events
description: Rebuild the graph or re-process archived events with just replay — re-produces events from the S3 archive back onto the Kafka bus (disaster recovery, schema change, retro trips).
---
# Replay events

The S3 archive is the permanent record, and the graph can be rebuilt from it. `just replay` reads every `events/**/event.json` in the archive
bucket and sends the matching events to `wos.events.v1` again, in the order the API first received them.

## Read first
- services/graph-writer/README.md: how a replay updates the graph.
- tools/README.md: the `replay` command.

## Commands
```bash
just replay --dry-run                       # count the events and print the first 10
just replay --reset                         # rebuild the whole graph
just replay --trip <tripId> --reset         # rebuild one trip
just replay --trip <tripId>                 # fill gaps in one trip
just replay --since 2026-07-01T00:00:00Z    # by capture time; combines with --trip
```
It needs AWS credentials for account 458443189947 and these variables: `WOS_ARCHIVE_BUCKET`, `WOS_KAFKA_BROKERS`, `WOS_KAFKA_API_KEY`,
`WOS_KAFKA_API_SECRET` and `WOS_LEDGER_TABLE`. GETTING_STARTED §18.1 sets them all.

## Gotchas
- Run `just replay --dry-run` before `--reset`: it reads and checks the whole archive and changes nothing. An archived event that is not valid stops every run, so correct it or the schema first.
- A `--reset` run that stops part way leaves trips without their chain positions. Run it again until it ends with `replay complete`.
- During a live trip a `--reset` replay can take about 0.4 s per event, and the trip's new events wait behind it.
- Without `--reset`, the graph-writer skips every event it has already written. `--reset` works on an empty graph and on one that still holds the trips.
- Edited and deleted events stay edited and deleted.
- Deleted trips stay deleted. Before it sends anything, the replay writes the tombstone of every archived `trip_delete` to the ledger, also for trips outside `--trip` and `--since`, then sends the `trip_delete` events in scope and leaves out the other events of those trips. The dry run counts the `trip_delete` events and leaves out the rest. To restore a deleted trip, follow docs/UNPUBLISH_PLAN.md.
- A trip started with "Publish while live" off stays held until its `trip_end`, because the graph-writer stores the hold from the replayed `trip_start`. A finished trip keeps its page. Into an empty ledger, a finished held trip's page goes when its `trip_start` replays and returns with its `trip_end`, and a live trip whose hold was released through the API is held again.
- Every consumer sees a replay. With `--reset`, notes that start with `@bot` are answered again, and the new answers replace the old ones in the phone's Inbox. Each answer costs a model call and counts toward the daily limit of 30.
- Stays come from the Flink job and are not archived. To restore them, replay while the job runs: `just live-up`, `just replay`, wait for it to finish, `just live-down`. If the graph still holds stays from an older version of the job, delete those `:Stay` nodes first, or they appear twice.
- A stay around a deleted event with coordinates does not come back: the job emits it again, and the graph-writer drops it. This holds after the ledger is lost too: the replay records the archived deletes first, and the graph-writer records the fix's capture time again when the deleted fix comes through. A stay left behind a fix deleted before the graph-writer kept capture times is removed when its trip is replayed with `--reset`.
