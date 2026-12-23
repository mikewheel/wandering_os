# Live-publisher

A Lambda function that keeps a trip's public page current while the trip is happening. Each batch of events triggers a rebuild of that trip's files, at most once per 45 seconds. A change that arrives inside those 45 seconds is marked pending, and a one-minute schedule rebuilds the page once they have passed. A page built from the S3 archive because the graph did not answer is marked pending too, and built again once the graph answers. The function also keeps the homepage map current with events captured outside any trip.

![The web stack: publishers, blog bucket, CloudFront, viewer](../../docs/diagrams/stack-web.svg)

## Entry point

`handler` in [src/handler.ts](src/handler.ts) builds the dependencies. The logic is `createLivePublisherHandler` in [src/live.ts](src/live.ts), which calls `publishTrip` from the [publisher](../publisher/README.md). Scrubbing, the processing of photos, voice notes and videos, and the file formats all live there.

The function has two triggers, and the handler tells them apart by the shape of the event. Any other event throws.

| Trigger | Event | Work |
|---|---|---|
| Kafka | A batch from `wos.graphed.v1`, group `wos-live-publisher-graphed`: each `wos.events.v1` and `wos.derived.v1` record (events, Flink stays and live statistics), forwarded by the [graph-writer](../graph-writer/README.md#forwarding-to-the-live-publisher) once it is stored. A `trip_delete` comes before the graph-writer writes its batch, and an edit or delete also from a batch that it cannot write | Rebuild the pages the batch touches, or mark them pending inside the debounce window |
| Schedule | `{"wos":"flush-pending"}`, the constant input of the EventBridge rule `PendingRebuildSchedule`, every minute. One such invocation is a tick | Rebuild the pending pages whose window has passed |

| | |
|---|---|
| Reads | What the publisher reads, plus debounce markers and trip start times in the ledger table |
| Writes | Blog bucket and debounce markers; CloudFront invalidations for the files of deleted events and deleted trips |
| On failure | Kafka: batch metadata to the SQS queue `wos-events-dlt`. Schedule: Lambda drops the failed tick, and the next one starts a minute later |

## Design

### Debounce

The ledger row `TRIP#<id>` / `PUBLISH` is the trip's marker ([markers.ts](src/markers.ts)). `lastPublishedAt` is the start of the last rebuild.

| Situation | Action |
|---|---|
| The trip was rebuilt within the last 45 seconds | Skip the rebuild and mark the trip pending |
| The batch has a `trip_start` or `trip_end` | Rebuild now |
| The batch has a `trip_end` | Publish with status `archived` and the end time from the event. The marker keeps the end time for later rebuilds |
| The batch has an `event_edit` or `event_delete` | Rebuild now. The graph can lack the change: `publishTrip` lays the ledger's edits and deletes over the trip it loads, which comes from the archive when the graph does not answer. After a delete, also clear [the event's files](#files-of-a-deleted-event) from CloudFront. The delete of a question to `@bot` takes its replies off the page too, also while the graph still holds them |
| The batch has a `stay` | Rebuild now with that stay added. Flink closes the last one when it sees `trip_end`, so it arrives seconds after the final page. The graph-writer forwards the stays it drops too, so `publishTrip` leaves out a stay around a deleted event with coordinates |
| The batch has a `trip_delete` | Rebuild now. The graph-writer forwards a `trip_delete` before it writes its batch, after storing the trip's tombstone, so it arrives while the graph is unreachable too. The tombstone withholds the trip as `deleted`, so `publishTrip` deletes `trips/<id>/*` and removes the trip from `trips/index.json` and `atlas/data.json` without reading the graph. Then one invalidation of `/trips/<id>/*` with the reference `trip-delete-<tripId>` clears the trip's files from CloudFront |
| The trip is hidden, held until it ends, or deleted | `publishTrip` deletes leftover files and writes nothing; the marker is still updated. The log line gives the reason, `hidden`, `held` or `deleted` |
| No rebuild has started for the trip, and its `trip_start` is in neither the batch nor the ledger | Skip the batch without a marker and log `waiting for trip_start`. The `trip_start` batch builds the first page with every event before it. A batch with a `trip_delete` is never skipped, because the final-pass publisher can have built a page the function has no marker for |

### Trips held until they end

A trip whose `trip_start` carried `meta.publishWhileLive: false` is held (PRD §9.3). The function keeps consuming its batches and keeps its marker current, and every rebuild, from a batch or a tick, writes nothing for it.

- **`trip_end`.** The graph-writer stores `endedAt` before it forwards the event, so the `trip_end` batch publishes the whole trip as `archived`, with every photo. On a long trip that is the slowest rebuild, and the function's five-minute timeout is sized for it.
- **Release.** `POST /v1/trips/{tripId}/publish` ends the hold and runs the final-pass publisher. Later batches keep the page current, as for any live trip.

### Files of a deleted event

A photo, a voice note, or a video and its poster have a public address that CloudFront caches for a year. Two deletions make it stop answering:

| Copy | Removed by |
|---|---|
| In the blog bucket | The next publish of the page, by this function or by the final pass that Re-publish starts |
| In CloudFront | This function, which invalidates `/trips/<id>/assets/<eventId>*`, or `/atlas/assets/<eventId>*` for an event outside a trip, after the rebuild for an `event_delete`. The final pass sends no invalidation, and its role does not allow one |

The graph-writer forwards an `event_delete` also from a batch that it cannot write, so the address stops answering while the graph is unreachable too.

### Pending rebuilds

Lambda commits a batch's offsets when the handler returns, so a skipped batch does not come back. These fields on the marker record that the page is behind. The rebuild that makes the page current clears them:

| Field | Meaning |
|---|---|
| `pendingSince` | When the page fell behind: the first skipped batch, or the start of a rebuild whose marker write was lost or that read the archive because the graph did not answer. It keeps its first value while the page is pending |
| `gsi1pk`, `gsi1sk` | `PUBLISH#PENDING` and the row's `pk`. They list the row in the ledger index `gsi1`, where one query finds every pending page |
| `retryAt` | Earliest time of the next scheduled attempt, set by a tick |
| `fromArchive` | The page [was built from the archive](#pages-built-from-the-archive) because the graph did not answer |

A tick works through the pending pages:

1. Query `gsi1` for `gsi1pk = PUBLISH#PENDING`. With nothing pending the tick ends here: one DynamoDB query, no graph connection and no log line.
2. Read each marker with a consistent read, because the index can trail the table. Skip the page unless `pendingSince` is set, `lastPublishedAt` is at least 45 seconds old and `retryAt` is absent or past.
3. Claim the page by setting `retryAt`. Other ticks leave the page alone until then.
4. Rebuild through the same code as a Kafka batch, with the trip end and the statistics from the marker.
5. Write the marker, without the pending fields when the page is current.

A batch that brings nothing for the homepage takes steps 2 to 5 for the homepage.

A skipped change reaches the page after the rest of the window plus one interval of the schedule: within about 1 minute 45 seconds. A rebuild by a tick starts a new window.

### Two writers for one page

A tick and a batch can rebuild the same page at the same time, and so can two batches from different partitions that both carry events outside a trip. The rebuild that loaded its data first can write its files last.

Every write to a marker adds one to its `rev` field. A tick's claim and the marker write that ends a rebuild are conditional on `rev`:

| Write | Condition | When the condition fails |
|---|---|---|
| The claim | `rev` is the value the tick read | Another writer changed the row first, and the tick skips the page |
| The marker write that ends a rebuild, on a tick or a batch | `rev` is the value the rebuild started from | The page is marked pending again and the log says `rebuild left pending`. A tick gives up its claim in the same write. A batch shortens a tick's claim to the function's five-minute timeout: a tick that is still at work ends within that time, and the claim of one that has finished or failed can have hours left. The next tick after the claim and the window rebuilds the page |

A batch rebuilds without claiming the page, so a tick that finds the page pending can run the same rebuild alongside it. This costs most at the `trip_end` of a held trip whose last fixes were debounced: the batch and the tick both encode every photo of the trip, one of their marker writes is lost, and the next tick rebuilds the trip a third time.

### Failed rebuilds

A rebuild of a pending page that throws is logged as `flush failed`. A tick then goes on to the next page, and a batch ends as usual. The page keeps its claim, so the next attempt waits until `retryAt`.

The claim lasts as long as the page has been pending, between one minute and six hours, and at least as long as the invocation can still run, which is up to the function's five-minute timeout. A page that cannot be rebuilt is attempted about 1, 6, 12, 24, 48 … minutes after the skip, with the wait doubling until it reaches six hours.

A Kafka batch with an event for the page ignores `retryAt` and rebuilds it.

### Pages built from the archive

`publishTrip` and `publishAtlasStrays` read the S3 archive when the graph does not answer. The archiver and the graph-writer read the bus separately, so the archive can lack events that the graph already has. This matters most at `trip_end`, after which no event rebuilds the page.

The page from the archive is published, and one marker write records it as built, pending and `fromArchive`. New events debounce as usual, and ticks build the page again:

| Built by | Next attempt |
|---|---|
| A batch | The first tick after the window |
| A tick | At the end of its claim, which stays as after a failed rebuild. The waits double up to six hours, so a page costs about four rebuilds a day while the graph stays paused |

A batch for the page shortens the wait. After the window it rebuilds the page at once. Inside the window its skip removes `retryAt`, so the first tick after the window rebuilds the page.

The wait also ends when the trip is hidden or deleted, which takes the page down. A page is current at once where the archive is the only source, as in Neptune mode. The final-pass publisher and `just publish` leave the marker alone.

### Once the graph answers again

The graph-writer retries a batch for about ten minutes and [gives it up](../graph-writer/README.md#edits-and-deletes-while-the-graph-is-unreachable). After a longer outage the graph answers and lacks those events until `just replay` has run. A tick that builds a `fromArchive` page therefore reads the graph and the archive, lays the ledger's edits and deletes over both, and compares their events ([compare.ts](../publisher/src/compare.ts)):

| The graph | The page is built from | Marker |
|---|---|---|
| Has every event of the archive | The graph | Current |
| Lacks events of the archive | The archive. The log says `primary trip source lacks archived events — falling back to the S3 archive` with their number, or `primary stray source …` for the homepage | Current. The batches that bring these events into the graph, on a retry or from the replay, build the page from it |
| Lacks events, and has some that the archiver has yet to store | The archive, with the same line | Pending. The next attempt comes at the end of the claim |
| Has no such trip | The archive | Current |

A batch with an event for the page reads the graph alone, which spares a read of the whole archive for every rebuild of a live trip. After a long outage its page lacks the events that the graph-writer gave up, until the replay. A trip whose `trip_end` is among them stays `archived`, because the marker keeps the end time that an archived page shows.

### Events outside a trip

A note, photo, voice note, video or other event of a published type without a trip id belongs on the homepage map. Its marker is `ATLAS` / `PUBLISH`, with the same fields. A skipped update marks the homepage pending, and [the first tick or batch](#pending-rebuilds) after the window rebuilds it. Edits and deletes are not held back.

### Live statistics

While the Flink job runs it emits a `live_stats.v1` record per trip each minute. [stats.ts](src/stats.ts) merges the values into `live.json`:

| Flink field | `live.json` field | Meaning |
|---|---|---|
| `kmSoFar` | `stats.km` | Distance so far |
| `counts`, summed | `stats.events` | Events in the latest one-minute window |
| `paceMinPerKm` | `stats.paceMinPerKm` | Current pace |

Invocations for different partitions can run at the same time, so the marker keeps the record with the newest `windowEnd` through a conditional write. A malformed statistics record is logged and skipped. Any other malformed record throws.

### Duplicates and cost

| Delivered twice | Effect |
|---|---|
| A batch, the second time inside the window | Skipped and marked pending. A tick rewrites the same files once |
| A batch, the second time after the window, or a batch that bypasses the debounce | Rewrites the same files |
| A tick, or a tick that starts while a slow one is still running | Finds nothing pending, or finds the page claimed and skips it |
| An `event_edit` or `event_delete` | Rebuilds the page with the same result, and CloudFront answers the invalidation of a deleted event's files with the one it made for the same reference. While the graph is unreachable, every retry of the graph-writer's batch forwards them again: up to eleven rebuilds from the archive. Each leaves the page pending, so a tick can add another |
| A `trip_delete` | The takedown finds nothing left. CloudFront answers the invalidation with the one it made for the same reference. While the graph is unreachable, every retry of the graph-writer's batch forwards the `trip_delete` again, with the same result |

Photos that are already in the blog bucket are skipped, and so are voice notes and videos that the current `MEDIA_PIPELINE_VERSION` wrote there, so a rebuild costs little. A file the cleaner refused, such as an HEVC video, is downloaded once: its original then carries the refusal in its tags, and later rebuilds read the tags in place of the file ([publisher README](../publisher/README.md#voice-notes-and-videos)). A rebuild that made a file loads the trip a second time, for the events that arrived meanwhile. One that found every file loads it once. A skipped batch costs one ledger write. To cut cost further, raise `WOS_DEBOUNCE_SEC` to 300; scheduled rebuilds wait for the same window.

### Logs

A Kafka batch logs a `batch` line with the event ids and offset spans of its records before anything is loaded. The lines of each rebuild follow, listed in [OBSERVABILITY.md](../../docs/OBSERVABILITY.md#a-trip-page-is-out-of-date).

## Configuration

Set in [infra/lib/web-stack.ts](../../infra/lib/web-stack.ts).

| Variable | Required | Meaning |
|---|---|---|
| `WOS_WEB_BUCKET` | Yes | Blog bucket |
| `WOS_ASSETS_BUCKET` | Yes | Original photos, voice notes and videos |
| `WOS_ZONES_TABLE` | Yes | Privacy zones table |
| `WOS_LEDGER_TABLE` | Yes | Debounce markers, trip visibility, holds and start times, edits and deletes |
| `WOS_DISTRIBUTION_ID` | Yes | CloudFront distribution to clear the files of deleted events and deleted trips from |
| `WOS_ARCHIVE_BUCKET` | This or the graph | Event archive |
| `WOS_GRAPH_SECRET_ARN` | This or the archive | Secret with the AuraDB address and credentials |
| `WOS_GRAPH_MODE` | No | `aura` (default) or `neptune` |
| `WOS_DEBOUNCE_SEC` | No | Seconds between rebuilds, default 45 |

## Tests

```bash
npm test --workspace services/live-publisher
```

[test/markers.int.test.ts](test/markers.int.test.ts) runs the marker store against DynamoDB Local in Docker and is skipped without Docker. The other tests run in memory.

| Test | Covers |
|---|---|
| [test/duplicate.test.ts](test/duplicate.test.ts) | Redelivered batches |
| [test/logs.test.ts](test/logs.test.ts) | The `batch` line |
| [test/schedule.test.ts](test/schedule.test.ts) | Ticks: duplicates, a tick and a batch on one page, failed rebuilds, unknown events |
| [test/debounce.test.ts](test/debounce.test.ts) | The timing rules and the pending mark |
| [test/conflict.test.ts](test/conflict.test.ts) | A marker that changes while its page is rebuilt |
| [test/graph-outage.test.ts](test/graph-outage.test.ts) | Pages built from the archive while the graph is silent: duplicates, the build from the graph that follows, a graph that lacks events after a long outage, the waits over two days of silence, new events meanwhile, lost marker writes, the homepage and trips that are taken down |
| [test/atlas.test.ts](test/atlas.test.ts) | Events outside a trip |
| [test/hidden.test.ts](test/hidden.test.ts) | Taken-down trips |
| [test/held.test.ts](test/held.test.ts) | Trips held until they end, and batches that arrive before `trip_start` |
| [test/revisions.test.ts](test/revisions.test.ts) | Edits and deletes, `coordsFrom` when an edit gives an event a place or removes it, and the replies to a deleted question on a trip page and the atlas, with the delete delivered twice |
| [test/revisions-graph-down.test.ts](test/revisions-graph-down.test.ts) | Edits and deletes that the graph-writer forwards from a batch the graph refuses, on every retry, for a trip page and for the homepage. The page is rebuilt from the archive with the changes and the stays it had and stays pending, and every retry writes the same page and sends CloudFront the same requests |
| [test/trip-delete.test.ts](test/trip-delete.test.ts) | Deleted trips: duplicates, the takedown inside the window with the trip's voice notes and videos, later records and a pending page on a tick |
| [test/trip-delete-graph-down.test.ts](test/trip-delete-graph-down.test.ts) | A `trip_delete` that the graph-writer forwards from a batch the graph refuses, on every retry, takes the page down. Every takedown sends CloudFront the same request, which makes one invalidation |
| [test/stays.test.ts](test/stays.test.ts) | Stays |
