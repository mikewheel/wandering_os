# Testing

![Each component and the test suites that cover it](diagrams/test-map.svg)

## Running the tests

From the repo root, after `npm ci`:

| Suite | Command | Needs |
|---|---|---|
| All TypeScript | `npm test --workspaces --if-present` | Docker and exiftool for full coverage |
| One workspace | `npm test --workspace services/<name>` (or `infra`, `tools`, `web`) | See [Optional tools](#optional-tools) |
| Type check | `npm run typecheck` | |
| Viewer end to end | `npm run test:e2e --workspace web` | Chromium and WebKit: `cd web && npx playwright install --with-deps chromium webkit`. Port 4173, or the port in `WOS_E2E_PORT` |
| Flink | `flink/gradlew -p flink test` | Java 17 |
| iOS app | See below | Xcode with the iOS 26 SDK |

```bash
xcodebuild test -project app/BasicEventProducer.xcodeproj -scheme BasicEventProducer \
  -destination 'platform=iOS Simulator,id=<simulator-id>' CODE_SIGNING_ALLOWED=NO
```

`xcrun simctl list devices available` prints simulator ids.

### Optional tools

Suites that need a missing tool are skipped, so check the skipped count before trusting a pass.

| Tool | Suites |
|---|---|
| Docker | Neo4j: `services/shared`, `graph-writer`, `mcp`, `publisher`, `responder`. Redpanda: `services/shared`. DynamoDB Local: `services/api`, `services/live-publisher`, `services/mcp`, `services/shared`. The first run pulls images and can take several minutes. |
| `exiftool` (`brew install exiftool`) | `services/publisher/test/assets.exif.test.ts`, `services/publisher/test/media.exif.test.ts`, `tools/test/import-photos.exif.test.ts`, `tools/test/import-photos.prepare.test.ts` |
| `just` (`brew install just`), `sips` (part of macOS) | One test each in `tools/test/import-photos.prepare.test.ts` |

To run the `graph-writer`, `mcp`, `publisher` and `responder` suites against your own Neo4j, set `WOS_GRAPH_URI`, `WOS_GRAPH_USER` and `WOS_GRAPH_PASSWORD`. They write trips whose ids start with `test-`, and at the end of each file they remove what it wrote. A run that is cut off leaves its trips behind.

## Where to start reading

| To learn | Read |
|---|---|
| What the v0.1.0 app sends | [services/shared/fixtures/](../services/shared/fixtures) |
| How payloads become canonical events | [services/shared/test/envelope.test.ts](../services/shared/test/envelope.test.ts) |
| What the API accepts and rejects | [services/api/test/produce.test.ts](../services/api/test/produce.test.ts) |
| How late events join a trip's timeline | [services/graph-writer/test/writer.int.test.ts](../services/graph-writer/test/writer.int.test.ts) |
| What friends can and cannot see | [services/mcp/test/scrub.test.ts](../services/mcp/test/scrub.test.ts) |
| The whole path on a realistic trip | [services/mcp/test/journey-july4.int.test.ts](../services/mcp/test/journey-july4.int.test.ts) |

## What the suites guarantee

### Old app payloads keep working

The fixtures are real v0.1.0 payloads: a note, a location, a location stream and a photo. Three suites parse the same files:

- `services/shared/test/envelope.test.ts`, the shared normalizer
- `services/api/test/produce.test.ts`, the upload endpoint
- `flink/…/EnvelopeSerdeGoldenTest.java`, the stream job

### Duplicate deliveries are harmless

Kafka can deliver a message more than once, and EventBridge can do the same with a scheduled invocation. Each consumer has a test that delivers the same event twice:

| Consumer | Test | Second delivery |
|---|---|---|
| archiver | [handler.test.ts](../services/archiver/test/handler.test.ts) | Overwrites the same S3 key |
| graph-writer | [handler.test.ts](../services/graph-writer/test/handler.test.ts) | Changes nothing |
| graph-writer, location fixes stored together | [runs.int.test.ts](../services/graph-writer/test/runs.int.test.ts) | Changes nothing, also for a fix that is twice in one batch and for a batch delivered again in other pieces |
| graph-writer, a `trip_delete` | [handler.test.ts](../services/graph-writer/test/handler.test.ts) | Writes the same tombstone and forwards the `trip_delete` again, also while the graph is unreachable |
| graph-writer, an edit or delete it cannot write | [handler.test.ts](../services/graph-writer/test/handler.test.ts) | Forwards it again, and once more with its batch when that is written |
| graph-writer, a reply to a deleted question | [replies.int.test.ts](../services/graph-writer/test/replies.int.test.ts) | Changes nothing |
| live-publisher, Kafka batch | [duplicate.test.ts](../services/live-publisher/test/duplicate.test.ts) | Writes identical files |
| live-publisher, scheduled tick | [schedule.test.ts](../services/live-publisher/test/schedule.test.ts) | Finds the page rebuilt, or claimed by the first delivery, and skips it |
| live-publisher, a batch while the graph does not answer | [graph-outage.test.ts](../services/live-publisher/test/graph-outage.test.ts) | Leaves the page from the archive as it is, and pending. A tick builds it from the graph once |
| live-publisher, a `trip_delete` | [trip-delete-graph-down.test.ts](../services/live-publisher/test/trip-delete-graph-down.test.ts) | Finds the page gone and sends the same CloudFront invalidation request, which CloudFront answers with the first invalidation |
| live-publisher, an edit or delete | [revisions-graph-down.test.ts](../services/live-publisher/test/revisions-graph-down.test.ts) | Writes the same page and sends the same CloudFront invalidation request, which CloudFront answers with the first invalidation |
| live-publisher, a held trip | [held.test.ts](../services/live-publisher/test/held.test.ts) | Writes nothing while the trip is held, and identical files for `trip_end` |
| responder | [handler.test.ts](../services/responder/test/handler.test.ts) | Sends the same reply id, which the API drops, and rewrites the same inbox row |
| API | [produce.test.ts](../services/api/test/produce.test.ts) | Answers 202 with `duplicate: true` and sends nothing to Kafka |

The same suites check that an unparseable record throws, so Lambda retries it and then sends it to the dead-letter queue.

The app can read an Apple Watch workout from Health more than once. The ids of its event and of its route's fixes are derived from the workout's own id ([WorkoutIdentityTests.swift](../app/BasicEventProducerTests/WorkoutIdentityTests.swift)), and a second read adds and sends nothing ([WorkoutImporterTests.swift](../app/BasicEventProducerTests/WorkoutImporterTests.swift)).

### A refused batch changes nothing

- [api/test/produce.test.ts](../services/api/test/produce.test.ts) puts each reason to refuse an event behind a location fix, a `trip_delete` and an uploaded video, and finds only reads of DynamoDB and S3 and nothing sent to Kafka.
- [api/test/ledger.int.test.ts](../services/api/test/ledger.int.test.ts) finds the trip, the active-trip pointer and the event rows unchanged after a refused batch that held a `trip_delete`. It also covers the events that build on an earlier one of their batch, such as an edit, a delete or a new time.

### Late events land in the right place

- [splice.property.int.test.ts](../services/graph-writer/test/splice.property.int.test.ts) inserts events in random order and compares the result with sorted insertion. It also gives events random new times through edits, delivered in random order among the events or after all of them, and compares the result with the trip captured at those times. Each case is also delivered in Kafka batches of several sizes, and every delivery is replayed into the kept graph and compared again.
- [runs.int.test.ts](../services/graph-writer/test/runs.int.test.ts) delivers a trip in batches in which location fixes are stored together: in eight orders of arrival, as a late backlog in one gap of the trip or in several, among edits, deletes and stays, during a replay into the kept graph, after one that ended early and is run again, and with a crash after every step of a run. The whole graph and the ledger have to equal those of one event per batch.
- [cut-short.int.test.ts](../services/graph-writer/test/cut-short.int.test.ts) commits every statement on its own, as Neptune does, stops a write after each of them, and expects the redelivery to repair the trip.
- [revisions.int.test.ts](../services/graph-writer/test/revisions.int.test.ts) compares a trip with edits, moves and deletes, delivered before, after and among their targets, with the trip captured at the final text, times and places.
- [replies.int.test.ts](../services/graph-writer/test/replies.int.test.ts) compares a trip whose question to `@bot` was deleted, with the reply arriving before or after the delete and among late uploads, with the trip in which the question was never asked.
- [StayPointDetectorTest.java](../flink/src/test/java/dev/wanderingos/flink/StayPointDetectorTest.java) and [LiveStatsTest.java](../flink/src/test/java/dev/wanderingos/flink/LiveStatsTest.java) deliver location batches late and expect the same stays and statistics.

### The phone shows what the server has

| Test | Checks |
|---|---|
| [ServerValuesTests.swift](../app/BasicEventProducerTests/ServerValuesTests.swift) | An event on the phone goes back to the server's text, time and place, and a trip to its name, when an edit is refused or discarded, with the edits that still wait on top. Each pair of edits, of one field or of two, is accepted, refused and discarded in both orders. The refusal of a batch counts for none of its events, and a refused edit that is sent again and accepted brings its change back. An event whose upload is unconfirmed goes out with the changes of its unsent edits, those of a refused one included, and once it is confirmed it goes back to what the server stored |
| [EventStateTests.swift](../app/BasicEventProducerTests/EventStateTests.swift), [EventStateScreenTests.swift](../app/BasicEventProducerTests/EventStateScreenTests.swift) | An event's screen asks `GET /v1/events/{eventId}`, and the event takes the text, time and place that changed on the website, with the phone's waiting edits on top. An answer from before an edit that was accepted meanwhile is dropped. An event deleted on the website says so, takes no edit, and leaves the phone without queueing anything. An unedited event keeps its values to the last digit, and a failure changes nothing |
| [TripStateTests.swift](../app/BasicEventProducerTests/TripStateTests.swift) | A trip under way or past, and its `trip_start`, take the name that `GET /v1/trips/{tripId}` answers. A rename made on the phone stays on top while it waits, and a name from before it was accepted is dropped |
| [WorkoutImporterTests.swift](../app/BasicEventProducerTests/WorkoutImporterTests.swift), [WorkoutScreenTests.swift](../app/BasicEventProducerTests/WorkoutScreenTests.swift) | An imported Apple Watch workout shows the edits made on the phone and on the website, and reading it from Health again leaves them as they are |
| [EventDraftTests.swift](../app/BasicEventProducerTests/EventDraftTests.swift) | When the event changes while the edit sheet is open, an untouched field takes the new value, a touched one keeps what the owner entered, and Save sends only the fields the owner changed |
| [EarlierStoreTests.swift](../app/BasicEventProducerTests/EarlierStoreTests.swift) | A store saved before the event had these attributes opens with its events |

### A page shows the edits and deletes that the graph lacks

The publishers lay the ledger's edits and deletes over the trip they load.

- [overlay.test.ts](../services/publisher/test/overlay.test.ts) makes 400 random trips with edits, moves and deletes, and as many sets of events outside every trip. However many of those a trip had applied when it was loaded, the result has to equal the trip built from the revised events.
- [golden.int.test.ts](../services/publisher/test/golden.int.test.ts) does the same for a few random trips against Neo4j, before and after the graph-writer has applied the rest.
- [handler.test.ts](../services/graph-writer/test/handler.test.ts) and [revisions-graph-down.test.ts](../services/live-publisher/test/revisions-graph-down.test.ts) take the graph away. The graph-writer forwards the edits and deletes of the batch it cannot write, and the live-publisher rebuilds the trip's page and the homepage with them from the archive, and removes a deleted photo from the bucket and from CloudFront.
- [archiveStays.test.ts](../services/publisher/test/archiveStays.test.ts) rebuilds a page from the archive, which has no stays. The page has to keep those it showed, except one around a deleted fix or inside a new privacy zone.

### A page built while the graph is down is built again

[graph-outage.test.ts](../services/live-publisher/test/graph-outage.test.ts) silences the graph while the archive lacks the last captures of a trip. The live-publisher publishes the page from the archive and keeps it pending. Ticks try the graph again at growing intervals, up to six hours, and one answer puts the missing captures on the page and ends the attempts. The same holds for the homepage, for events and deletes that arrive meanwhile, and for two rebuilds that overlap. A trip that is taken down leaves nothing pending.

After an outage longer than the graph-writer's retries, the graph lacks events until a replay. The page has to keep those events, the end of the trip included. [compare.test.ts](../services/publisher/test/compare.test.ts) covers which of the two sources a trip and the homepage come from: when either lacks an event or a location fix, when a delete has reached only one of them, and when one cannot be read. [golden.int.test.ts](../services/publisher/test/golden.int.test.ts) runs the comparison on random trips in Neo4j, where it has to find every archived event.

### A distant graph keeps up with a drive

The database can be on another continent, so a write takes as long as its round trips. [round-trips.test.ts](../services/graph-writer/test/round-trips.test.ts) counts them and fails when 25 location fixes in a batch, or one event at the end of its trip, take more than three, or when 25 late fixes in one gap take more than four. [graph.test.ts](../services/shared/test/graph.test.ts) checks that the statements of a transaction leave without waiting, run in the order they were issued, and commit only when all of them succeeded.

### Private data stays private

| Test | Checks |
|---|---|
| [api/test/produce.test.ts](../services/api/test/produce.test.ts) | The produce log lines hold ids, counts and the request id, and no token, request body, coordinates, device metadata, IP address or user agent |
| [mcp/test/scrub.test.ts](../services/mcp/test/scrub.test.ts) | Zones and device metadata are removed from query results, including coordinates returned under another name |
| [mcp/test/cypher-guard.test.ts](../services/mcp/test/cypher-guard.test.ts) | Custom queries are read-only, with a row limit and a timeout |
| [mcp/test/server-hidden.test.ts](../services/mcp/test/server-hidden.test.ts) | A hidden trip looks the same as one that does not exist. `query_graph` drops the rows of a deleted trip that leaves the graph during the call, and of an event that reaches a hidden trip just before the query |
| [mcp/test/server-held.test.ts](../services/mcp/test/server-held.test.ts) | To friends and anonymous callers, a trip held until it ends, or one the ledger has no row for, looks the same as one that does not exist. The owner sees it |
| [mcp/test/server-deleted.test.ts](../services/mcp/test/server-deleted.test.ts) | A deleted trip looks the same as one that does not exist to every tool on every tier, and to the owner's `query_graph` for stored values, while the graph still holds it and after |
| [mcp/test/server-deleted-events.int.test.ts](../services/mcp/test/server-deleted-events.int.test.ts) | With a delete in the ledger only, every tool on every tier answers as it does once the graph-writer has applied the delete: without the event, the bot replies to it and the stays around it. An event of a type that cannot be deleted stays. Which stays go depends on the event's time and place as captured, whatever an edit made of them |
| [mcp/test/server-deleted-events.test.ts](../services/mcp/test/server-deleted-events.test.ts) | Every tool fails while the server cannot tell which events are deleted. `query_graph` drops the rows of a deleted event that leaves the graph during the call |
| [mcp/test/server-roles.test.ts](../services/mcp/test/server-roles.test.ts) | Friends and anonymous callers get seven tools, and a call to `query_graph` reaches no graph. The owner gets eight |
| [mcp/test/server-stats.test.ts](../services/mcp/test/server-stats.test.ts) | `graph://stats` for friends and anonymous callers leaves out the trips withheld from them |
| [mcp/test/server-strays.test.ts](../services/mcp/test/server-strays.test.ts), [mcp/test/tools.int.test.ts](../services/mcp/test/tools.int.test.ts) | Of the events outside every trip, friends and anonymous callers get the ones in the homepage file the publisher writes, with the same text and place, and `graph://stats` counts those alone, by their type. The others look the same as events that do not exist. The owner sees all of them |
| [mcp/test/server-fail-closed.test.ts](../services/mcp/test/server-fail-closed.test.ts) | A server for friends, anonymous callers or no role, built without the list of trips they may see, withholds every trip from every tool and from `graph://stats`, and logs a warning. The owner's server sees every trip that is not hidden |
| [api/test/trips.test.ts](../services/api/test/trips.test.ts) | The owner trip list answers the owner token alone, and holds each trip's id, name, dates, status and withheld reason, nothing else of its ledger row. One event answers the owner token alone, with eight fields: its text, time and place, and none of its device metadata |
| [web/e2e/owner-trips.spec.ts](../web/e2e/owner-trips.spec.ts) | A visitor's homepage asks the API for nothing and lists no hidden or held trip |
| [live-publisher/test/held.test.ts](../services/live-publisher/test/held.test.ts) | A held trip has no files and no entry in the trip list or on the homepage map until `trip_end` or a release |
| [publisher/test/atlasStrays.test.ts](../services/publisher/test/atlasStrays.test.ts) | A rebuild of the homepage map leaves out hidden, held and deleted trips, and an unpublished trip whose `trip_start` has not arrived, also when that `trip_start` arrives with a hold while the rebuild reads the ledger |
| [publisher/test/tripsIndexRace.test.ts](../services/publisher/test/tripsIndexRace.test.ts), [api/test/trips.test.ts](../services/api/test/trips.test.ts) | A trip taken down while another trip is being published stays off the trip list, and a trip published during a takedown stays on it. A write that keeps losing fails the publish or the takedown |
| [publisher/test/visibility.test.ts](../services/publisher/test/visibility.test.ts) | A trip hidden while it is being published, during the build or between two of the writes, ends without files and off both lists |
| [publisher/test/atlasRace.test.ts](../services/publisher/test/atlasRace.test.ts) | A trip taken down while the homepage map is rebuilt stays off the map, and what a publish writes in the meantime stays on it |
| [shared/test/envelope.test.ts](../services/shared/test/envelope.test.ts), [api/test/ledger.int.test.ts](../services/api/test/ledger.int.test.ts) | An event sent under an upper-case id is stored in lower case, the spelling under which a delete looks for its row and its published files |
| [publisher/test/scrub.test.ts](../services/publisher/test/scrub.test.ts) | Zones apply to routes, stays and events on trip pages, also to a place set by an edit. A place that a zone dropped has no mark saying it came from the route |
| [web/src/securityHeaders.test.ts](../web/src/securityHeaders.test.ts) | The site's Content-Security-Policy allows exactly the sources the viewer uses: requests to the owner API and the map hosts that `config.ts` and `lib/basemap.ts` name, `data:` images, and workers from the site alone. It allows no inline script, `eval` or wildcard host. `vite preview` sends the same headers as CloudFront |
| [web/e2e/csp.spec.ts](../web/e2e/csp.spec.ts) | A browser test fails when its page, or a worker the page starts, breaks the policy, at the worker's first line too. No worker starts from a `blob:` URL |
| [publisher/test/assets.exif.test.ts](../services/publisher/test/assets.exif.test.ts) | GPS and device tags added to a photo are gone after publishing |
| [publisher/test/media.exif.test.ts](../services/publisher/test/media.exif.test.ts) | Place, device and date tags added to a voice note or video, and an iPhone clip's timed location track, are gone after publishing. Cover art stamped with a place and a camera leaves no trace in the video's poster or its stored copy |
| [responder/test/respond.test.ts](../services/responder/test/respond.test.ts) | Coordinates inside a zone never reach the model |
| [ZoneFilterTests.swift](../app/BasicEventProducerTests/ZoneFilterTests.swift), [PolygonZoneTests.swift](../app/BasicEventProducerTests/PolygonZoneTests.swift), [ZoneSyncTests.swift](../app/BasicEventProducerTests/ZoneSyncTests.swift) | Fixes in a zone are discarded on the phone, except in zones with a decoy the server has had for two minutes |
| [ZoneSyncTests.swift](../app/BasicEventProducerTests/ZoneSyncTests.swift), [MissingZonesScreenTests.swift](../app/BasicEventProducerTests/MissingZonesScreenTests.swift) | A phone that cannot read a zone it stored saves no position until a sync has brought it back or, when the server never confirmed it, the owner has checked the list |
| [LocationStreamEngineTests.swift](../app/BasicEventProducerTests/LocationStreamEngineTests.swift) | A launch starts location tracking only if it was on when the app stopped, during a trip that is neither paused nor deleted, also when Health launched the app for a new workout. The zones stored on the phone apply to the first fix, and while some may be missing neither a launch, the switch nor Resume starts tracking, and the resume marker has no place |
| [PlaceEditTests.swift](../app/BasicEventProducerTests/PlaceEditTests.swift), [EventRevisionTests.swift](../app/BasicEventProducerTests/EventRevisionTests.swift) | A place set by an edit cannot lie inside a zone without a decoy, or inside a zone whose decoy the server has not had for two minutes. Inside a zone whose decoy the server has, it can. No place can be set while zones may be missing on the phone |
| [ZoneGeometryTests.swift](../app/BasicEventProducerTests/ZoneGeometryTests.swift), [PrivacyZoneEditorTests.swift](../app/BasicEventProducerTests/PrivacyZoneEditorTests.swift), [shared/test/zones.test.ts](../services/shared/test/zones.test.ts) | The editor saves only shapes and decoys that pass the app's rules, and the server accepts the zone it writes |
| [VideoOptimizerTests.swift](../app/BasicEventProducerTests/VideoOptimizerTests.swift) | A video the app prepares from an HEVC clip with an iPhone's place, make, model, software and date is H.264 and AAC in an MP4 whose only metadata is its cover art |
| [WorkoutRoutePlanTests.swift](../app/BasicEventProducerTests/WorkoutRoutePlanTests.swift), [WorkoutRouteBacklogTests.swift](../app/BasicEventProducerTests/WorkoutRouteBacklogTests.swift), [WorkoutImporterTests.swift](../app/BasicEventProducerTests/WorkoutImporterTests.swift), [EventStoreImportTests.swift](../app/BasicEventProducerTests/EventStoreImportTests.swift) | A watch route keeps only the points inside its trip, outside its pauses, away from the phone's own fixes, those deleted included, and allowed by the zone rule for phone fixes, also by a zone that arrives while the route is read. No route is read while zones may be missing on the phone, and the routes that waited are read once the zones are back. The server is asked about a workout before its route is read, and without an answer the route waits. The route of a workout deleted on the phone or on the website stays in Health, and that of one only cleared from the phone joins the trip |
| [WorkoutImportPlanTests.swift](../app/BasicEventProducerTests/WorkoutImportPlanTests.swift), [WorkoutEnvelopeTests.swift](../app/BasicEventProducerTests/WorkoutEnvelopeTests.swift), [WorkoutImporterTests.swift](../app/BasicEventProducerTests/WorkoutImporterTests.swift) | Workouts outside a trip stay on the phone, and a workout event carries no coordinates, device block or health metrics |

### A deleted trip stays deleted

| Test | Checks |
|---|---|
| [graph-writer/test/trip-delete.int.test.ts](../services/graph-writer/test/trip-delete.int.test.ts) | The trip leaves the graph in transactions of at most 1,000 nodes, and the redelivery after a crash between them removes the rest. Later events and stays, including a stay that commits during the delete and one redelivered after a crash part way, leave nothing behind. A replay with the graph or the ledger lost ends without the trip |
| [live-publisher/test/trip-delete.test.ts](../services/live-publisher/test/trip-delete.test.ts) | The page and its photos, voice notes, videos and video posters leave the bucket and CloudFront at once, inside the debounce window too and for a page the final pass built before the trip's `trip_start` was stored, and neither a later record nor a pending rebuild brings them back |
| [live-publisher/test/trip-delete-graph-down.test.ts](../services/live-publisher/test/trip-delete-graph-down.test.ts), [graph-writer/test/handler.test.ts](../services/graph-writer/test/handler.test.ts) | With the graph unreachable, the graph-writer writes the tombstone and forwards the `trip_delete` before it touches the graph, on every retry of the batch, and the live-publisher takes the page down. The retries repeat one CloudFront invalidation request, which CloudFront answers with the first invalidation |
| [tools/test/replay.test.ts](../tools/test/replay.test.ts), [tools/test/replay-deleted-trips.test.ts](../tools/test/replay-deleted-trips.test.ts) | A replay writes the tombstone of every archived `trip_delete`, also outside `--trip` and `--since`, before it sends anything, and leaves out the other events of deleted trips |
| [TripStateTests.swift](../app/BasicEventProducerTests/TripStateTests.swift), [EventProducerTests.swift](../app/BasicEventProducerTests/EventProducerTests.swift) | A phone whose trip `GET /v1/trips/{tripId}` reports deleted stops recording it without sending `trip_end`, and sends none of the trip's events afterwards, its last fixes included. A failure, a `404` or no network leaves the trip as it was, and a past trip is asked about again until the server has answered |
| [TripDeletionTests.swift](../app/BasicEventProducerTests/TripDeletionTests.swift), [TripDeleteConfirmationTests.swift](../app/BasicEventProducerTests/TripDeleteConfirmationTests.swift), [TripDeletionScreenTests.swift](../app/BasicEventProducerTests/TripDeletionScreenTests.swift) | Once the owner confirms, the app queues one `trip_delete` for the trip the question names, only if that trip has ended, and sends it as the JSON the server's schema takes. The trip's events stay on the phone until the server accepts it, through failures and relaunches, and none of them is sent, a photo that iOS holds until the network returns included. A refusal, or a discard while the server cannot have it, brings the trip back. The question counts the events the server may not have |
| [WorkoutImportPlanTests.swift](../app/BasicEventProducerTests/WorkoutImportPlanTests.swift), [WorkoutImporterTests.swift](../app/BasicEventProducerTests/WorkoutImporterTests.swift) | An Apple Watch workout recorded during a trip marked deleted is not stored. Once the server has deleted a trip, the routes still to come to it are dropped, and one that is being read stores nothing. While the deletion waits on the phone its routes wait too, and they are read if the trip comes back |
| [InboxDeletionTests.swift](../app/BasicEventProducerTests/InboxDeletionTests.swift) | A reply of the bot leaves the phone's Inbox once the server has accepted the phone's deletion of its trip or its question, or has reported the trip deleted, also when no event on the phone names the trip. A reply that arrives later is left out. While the deletion waits, or after a refusal, it stays. The Outbox still asks about a trip after the Inbox has |
| [LateCaptureTests.swift](../app/BasicEventProducerTests/LateCaptureTests.swift), [LateCaptureScreenTests.swift](../app/BasicEventProducerTests/LateCaptureScreenTests.swift), [LibraryCapturePlanTests.swift](../app/BasicEventProducerTests/LibraryCapturePlanTests.swift) | A capture saved after the trip its screen opened during was deleted stays on the phone with that trip, from every capture screen. After a normal end, or with another trip under way, it goes out as usual |

### Large attachments reach the right event

| Test | Checks |
|---|---|
| [api/test/uploads.test.ts](../services/api/test/uploads.test.ts) | An upload link is signed for one key, the exact length and the content type, carries no checksum parameter, and is refused over the cap for its type |
| [api/test/produce.test.ts](../services/api/test/produce.test.ts) | An uploaded file is copied to its permanent key and the staged copy deleted. A retry after the copy continues and deletes any staged copy, and a later upload leaves an attached file as it is. A missing upload answers 409 before anything is stored, and a key that belongs to another event is refused without a call to S3 |
| [tools/test/smoke.test.ts](../tools/test/smoke.test.ts) | The smoke test's upload steps send the headers the API returned and fail on an unexpected status |
| [LargeAttachmentTests.swift](../app/BasicEventProducerTests/LargeAttachmentTests.swift) | The app sends a file of exactly 4 MiB inside the produce request and a larger one through a link, PUTs it with the link's headers and no token, then posts the event with its `uploadKey` and no file part. It asks for a new link after S3's 403, uploads again after a 409 `upload_missing`, starts no second upload after a relaunch, and cancels the upload of a deleted event |

The TypeScript suites sign links offline and mock S3, and the app's suite uses a scripted API and a stand-in for the upload session. The deployed functions take the AWS SDK from the Lambda runtime, so the [smoke test](DELIVERY.md#smoke-test) is the proof that S3 accepts a link and that the copy works: after each deploy it uploads a file through a link and has the API attach it.

### Infrastructure stays cheap and safe

[infra/test/synth.test.ts](../infra/test/synth.test.ts) builds the CloudFormation templates and checks for:

- no NAT gateways and no MSK
- the monthly budget and the cost anomaly monitor
- `project`, `stack` and `env` tags on every resource
- the site's security headers, the ones `vite preview` sends, on every CloudFront path except `/mcp`
- limited log retention
- the same Node.js runtime on every function of the project
- secret ARNs, and no secret values, in Lambda environment variables
- the permissions of each role
- a Managed Flink runtime that runs the Flink version in `flink/build.gradle`

## Other suites

| Suite | Covers |
|---|---|
| `services/api` | Every route: `produce`, `uploads`, `consume`, `zones`, `trips`, `live` |
| `services/mcp` | Tools, prompts, roles, rate limiting, presigned links, hidden and held trips, events outside trips, deleted events, the ledger scan |
| `services/publisher` | Page schema, photos, homepage map, publishing from the S3 archive when the graph is down, and a second build for what arrived while photos and recordings were processed |
| `services/live-publisher` | 45-second debounce, scheduled rebuilds of pending pages, a tick and a batch rebuilding one page, pages built from the archive during a graph outage, live statistics, hidden trips, trips held until they end |
| `services/responder` | Triggers, context, interview mode, the daily cap, the sign-in to Anthropic and the check that runs before a reply slot is reserved. Anthropic is a stub of the SDK or a stand-in for `api.anthropic.com`, STS and DynamoDB are mocked, and the trip's last events are read from a Neo4j container |
| `tools` | Replay, publish, trace, token management, photo import, smoke test, the restart check of `live-smoke.sh` against a stand-in for the AWS CLI, diagram renders, the Node versions that `bootstrap/preflight.sh` accepts |
| `infra/test/bundling.test.ts` | Deploys from a Mac ship Linux image libraries |
| `infra/test/bot-stack.test.ts` | The responder's Anthropic IDs and identity-token policy, the role's logical ID that the federation rule depends on, and the bundled STS client |
| `web` unit tests | Map, timeline and media staying in step, live updates, voice note and video players, owner mode, the owner's list of hidden and held trips, the question before publishing one of them, deleting a trip, edits and deletes of strays from their whole text, dialog focus, the owner's edit, move and delete rules against `services/shared`, the form owner mode posts, read by the API's own parser, trip time at the trip's UTC offset, the place picker, owner changes shown before the public page has them |
| `web/e2e` | Homepage, trip viewer, maps, voice note and video players, and owner mode, against `web/public/fixtures` served with the site's security headers: edits, deletes and inserts with a mocked API that reads the form with the API's own parser, a note moved in time and a photo given a new place, swipes, drags and pinches on the place map, the owner's list of hidden and held trips on the homepage, the question before publishing one of them, the gear of a trip that was hidden or deleted on another device, deleting a trip from its page and from that list, editing a long stray from its whole text, editing and deleting one from its map popup, a stray's popup whole inside maps from a small phone's to a laptop's and on a map of the whole world, dialogs closed while their request runs, the page catching up with a `data.json` the test publishes, and a link or a long name in every text of a page 320 and 375 px wide. The specs run in Chromium and WebKit. WebKit leaves out `harness.spec.ts` (Chromium's own switches), the finger gestures on the place map, the keyboard re-publish test and, on Linux, where CI runs, the voice note and video tests; [web/README.md](../web/README.md#commands) gives the reasons. A native `alert`, `confirm` or `prompt` fails the test that opened it, and so do a request to the production site or its API, which Chromium cannot reach, and a Content-Security-Policy violation. |
| `flink` | Stay detection and live statistics in an in-process Flink cluster, without Docker. `RuntimeVersionTest` checks that the runtime in `infra/lib/flink-stack.ts` runs the Flink version the job builds against |
| `app/BasicEventProducerTests` | Upload format, batching, uploads by link, video preparation, location tracking, trips, zones, settings, Apple Watch workout import. [app/README.md](../app/README.md) lists the files. |

## Coverage thresholds

| Scope | Minimum |
|---|---|
| Every package in `services/` | 80% of lines |
| `shared/src/envelope.ts`, `graph-writer/src/chains.ts`, `graph-writer/src/runs.ts`, `graph-writer/src/labels.ts`, `mcp/src/scrub.ts`, `publisher/src/scrub.ts`, `publisher/src/media.ts` | 100% of branches |

Each workspace sets its thresholds in `vitest.config.ts`. They apply only with the coverage flag, which CI uses:

```bash
npm test --workspaces --if-present -- --coverage
```

## What blocks a merge

| Workflow | Runs |
|---|---|
| [backend-ci.yml](../.github/workflows/backend-ci.yml) | Type check, all workspace tests with coverage, `cdk synth`. Docker, exiftool and `just` are available. |
| [web-ci.yml](../.github/workflows/web-ci.yml) | Unit tests, build, Playwright; the voice note and video tests also on macOS |
| [flink-ci.yml](../.github/workflows/flink-ci.yml) | Flink tests and the JAR build, `./gradlew test shadowJar` |
| [app-ci.yml](../.github/workflows/app-ci.yml) | Simulator build and unit tests, on pull requests |

The [smoke test](DELIVERY.md#smoke-test) is the only test that runs against the deployed system.

## Adding tests

Write the failing test first for changes in `services/`, `flink/` and `web/src/lib`. A new Kafka consumer starts with a duplicate-delivery test.
