# Live-publisher

A Lambda function that keeps a trip's public page current while the trip is happening. Each batch of events triggers a rebuild of that trip's files, at most once per 45 seconds. It also keeps the homepage map current with events captured outside any trip.

![The web stack: publishers, blog bucket, CloudFront, viewer](../../docs/diagrams/stack-web.svg)

## Entry point

`handler` in [src/handler.ts](src/handler.ts) builds the dependencies. The logic is `createLivePublisherHandler` in [src/live.ts](src/live.ts), which calls `publishTrip` from the [publisher](../publisher/README.md). Scrubbing, photo processing and the file formats all live there.

| | |
|---|---|
| Trigger | `wos.graphed.v1`, group `wos-live-publisher-graphed`: each `wos.events.v1` and `wos.derived.v1` record (events, Flink stays and live statistics), forwarded by the [graph-writer](../graph-writer/README.md) once it is stored |
| Reads | What the publisher reads, plus debounce markers in the ledger table |
| Writes | Blog bucket and debounce markers; CloudFront invalidations for deleted photos |
| On failure | Batch metadata to the SQS queue `wos-events-dlt` |

## Design

### Debounce

The ledger row `TRIP#<id>` / `PUBLISH` holds `lastPublishedAt` ([markers.ts](src/markers.ts)).

| Situation | Action |
|---|---|
| The trip was rebuilt within the last 45 seconds | Skip. The next batch or the final publish picks up the change |
| The batch has a `trip_start` or `trip_end` | Rebuild now |
| The batch has a `trip_end` | Publish with status `archived` and the end time from the event. The marker keeps the end time for later rebuilds |
| The batch has an `event_edit` or `event_delete` | Rebuild now. After a delete, also clear the event's photos from CloudFront, which caches them for a year |
| The batch has a `stay` | Rebuild now with that stay added. Flink closes the last one when it sees `trip_end`, so it arrives seconds after the final page. The graph-writer forwards the stays it drops too, so `publishTrip` leaves out a stay around a deleted event with coordinates |
| The trip is hidden | `publishTrip` deletes leftover files and writes nothing; the marker is still updated |

### Events outside a trip

A note or photo without a trip id belongs on the homepage map. Its debounce marker is `ATLAS` / `PUBLISH`. No `trip_end` will follow to trigger a final rebuild, so a skipped update sets `pendingSince` on the marker, and the next invocation after the window does the work. Edits and deletes are not held back.

### Live statistics

While the Flink job runs it emits a `live_stats.v1` record per trip each minute. [stats.ts](src/stats.ts) merges the values into `live.json`:

| Flink field | `live.json` field | Meaning |
|---|---|---|
| `kmSoFar` | `stats.km` | Distance so far |
| `counts`, summed | `stats.events` | Events in the latest one-minute window |
| `paceMinPerKm` | `stats.paceMinPerKm` | Current pace |

Invocations for different partitions can run at the same time, so the marker keeps the record with the newest `windowEnd` through a conditional write. A malformed statistics record is logged and skipped. Any other malformed record throws.

### Duplicates and cost

A redelivered batch falls inside the debounce window or rewrites the same files. Photos that are already in the blog bucket are skipped, so a rebuild costs little. To cut cost further, raise `WOS_DEBOUNCE_SEC` to 300.

## Configuration

Set in [infra/lib/web-stack.ts](../../infra/lib/web-stack.ts).

| Variable | Required | Meaning |
|---|---|---|
| `WOS_WEB_BUCKET` | Yes | Blog bucket |
| `WOS_ASSETS_BUCKET` | Yes | Original photos |
| `WOS_ZONES_TABLE` | Yes | Privacy zones table |
| `WOS_LEDGER_TABLE` | Yes | Debounce markers, trip visibility, edits and deletes |
| `WOS_DISTRIBUTION_ID` | Yes | CloudFront distribution to clear deleted photos from |
| `WOS_ARCHIVE_BUCKET` | This or the graph | Event archive |
| `WOS_GRAPH_SECRET_ARN` | This or the archive | Secret with the AuraDB address and credentials |
| `WOS_GRAPH_MODE` | No | `aura` (default) or `neptune` |
| `WOS_DEBOUNCE_SEC` | No | Seconds between rebuilds, default 45 |

## Tests

```bash
npm test --workspace services/live-publisher
```

All tests run in memory. [test/duplicate.test.ts](test/duplicate.test.ts) covers redelivery, [test/debounce.test.ts](test/debounce.test.ts) the timing rules, [test/hidden.test.ts](test/hidden.test.ts) taken-down trips, [test/revisions.test.ts](test/revisions.test.ts) edits and deletes, and [test/stays.test.ts](test/stays.test.ts) stays.
