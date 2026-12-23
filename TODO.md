# TODO

Open work in priority order: sections first, then items within each section. Each item names who does it: **You**, **Claude**, or **Decide** when a choice comes first. Last audit: 2026-12-21.

## Current state

| Part | State |
|---|---|
| Published site (travel.michaelwheeler.ai) | Works. Three trips from July. |
| API (`/v1/health`) | Works. Reports Kafka, graph and triggers as true. |
| Kafka | New Basic cluster on AWS us-east-1, created with Terraform. |
| Graph database (AuraDB) | New Free instance, rebuilt from S3. It runs in Belgium, about 90 ms per query from AWS. Free instances pause after 3 days without use and are deleted after 30 days paused. While it is paused, events still reach the S3 archive, but Lambda sends the graph-writer's failed batches to the dead-letter queue after 10 retries, and those events reach the graph and the pages only through `just replay`. |
| MCP server, `@bot` | Work. `@bot` signs in to Anthropic as its AWS role; no Anthropic key is stored. |
| Live pages, edits, pauses | Deployed, not yet tried on a real trip. |
| Flink | Deployed and stopped. Start it for a trip with `just live-up`. |
| Deploys from GitHub | Work. |
| iPhone app | Reinstalled 2026-12-21. Notes reach the server. |
| Event archive (S3) | Intact. |
| Tests | All pass: services, infra, tools, web, Flink, iOS. |
| Dependencies | Up to date within their version ranges, with no known vulnerabilities. Major upgrades are under Upkeep. |
| AWS cost | About $9 a month while idle, plus $1 to $8 for Kafka. |

## Trying it on a real trip

1. **Try the new behavior in production** · You. Start a short trip, then check that:
   - a stay and live statistics appear while Flink runs (`just live-up`, then `just live-down`);
   - a note sent outside a trip appears under "Stray Captures" within a minute;
   - an edited caption and a deleted photo on a live trip reach the page within a minute, and the photo's address stops working, both from the phone and from the website's owner mode;
   - on the website in the Blog tab, the edit dialog stays above the keyboard and the tab bar, and a pull inside an open dialog does not reload the page;
   - a trip can be paused and resumed;
   - pausing or ending the trip turns location tracking off (Settings shows "Streaming: Idle"), and the pause, resume and end markers carry a place;
   - a trip can be unpublished and republished from the phone and from the website;
   - a note that starts with `@bot` gets a reply in the Inbox tab.
2. **Deploy what waited for the trip test** · Claude. Merged but not deployed:
   - stays: deleting a location point inside a stay removes the stay;
   - voice notes: the publisher copies each recording into a clean file and publishes its transcript. After the deploy, run `just publish --atlas` and republish "Maiden Voyage", the trip with the one voice note;
   - publish while live, server half: a trip whose `trip_start` carries `publishWhileLive: false` stays off the site, and off MCP for friends, until it ends. Run the held-trip check in pull request 117 while no real trip is active;
   - request tracing: every stage logs the event's id and the API request id. Check it with the event id that the deploy's smoke test prints: `just trace <eventId> --since 1h` shows produce, the archiver, the graph-writer and the live-publisher with one request id;
   - videos: the publisher publishes a video with a cleaned copy and its cover art as the poster, and a failed publish keeps a good copy;
   - trip delete: a `trip_delete` event removes a whole trip from the graph, its page, the homepage, the atlas and MCP. Post one only after the deploy has finished, and run the check in pull request 122 with a `test-` trip;
   - deletes in the graph: deleting a question to `@bot` deletes its reply, and a `trip_delete` takes its page down while the graph is paused. Before the deploy, count the ledger's delete rows as pull request 139 says, and after it post a new `event_delete` for any deleted question that had a reply. Run the check in pull request 139 on a held `test-` trip. Flink stops counting a `trip_delete` as activity once `flink-deploy.yml` runs between trips;
   - MCP: `query_graph` answers the owner token only, and friends and anonymous callers no longer see held trips or trips without a ledger row, `graph://stats` included. Run the checks in pull request 126;
   - observability: a new stack, `WosObservabilityStack`, with the dashboard `wos-overview` and the saved query `WosTrace`; the API's access log, which `just trace` shows as `api-access`; and an alarm on failing live-publisher rebuilds. Run the checks in pull request 129;
   - time and place edits: the graph-writer moves an event to the time or place that an `event_edit` gives, on both chains, and the pages and MCP follow. Send such an edit only after the deploy has finished, and run the check in pull request 124 with a `test-` trip;
   - refused media: the publisher tags a voice note or video it refused, skips its download on later publishes, and deletes a stale copy only if it is unchanged. Run the checks in pull request 131;
   - the owner's trip list: `GET /v1/trips` and `GET /v1/trips/{tripId}` answer the owner token only, and the homepage in owner mode lists hidden and held trips, each with Re-publish. Run the checks in pull request 134;
   - MCP fails closed: a server for friends or anonymous callers that has no list of the trips they may see withholds every trip and logs a warning. Production always supplies the list, so answers stay the same. Run the checks in pull request 135;
   - security headers: CloudFront sends a Content-Security-Policy, HSTS, nosniff and a referrer policy with every page and trip file. Dispatch `web-deploy.yml` right after `backend-deploy.yml`, because the policy blocks the old fixture trips' photos until the web deploy replaces them. Run the checks in pull request 136;
   - MapLibre GL 6 on the website, with `web-deploy.yml`: both maps draw on a computer and in the Blog tab, and the deploy log's second sync pass deletes no `assets/maplibre-gl-worker-*` file;
   - the website's time and place editor in owner mode, also with `web-deploy.yml`, which must follow `backend-deploy.yml` because an older backend sends an edit without text to the dead-letter queue. Run the checks in pull request 138 on a `test-` trip;
   - the app's zone editor, its "Publish while live" switch, its uploads of files over 4 MB with videos prepared at 720p, its time and place editor, and what it learns from `GET /v1/trips/{tripId}` (a released hold, a trip deleted on another device), installed with `just flash` after the backend deploy, because an older server publishes a held trip live and refuses or drops an edit's new time or place.

   Finished when `backend-deploy.yml` and `web-deploy.yml` have run after the test, the production checks in pull requests 110, 111, 117, 119, 122, 124, 125, 126, 128, 129, 131, 134, 135, 136, 138 and 139 pass, and the new app is on the phone.
3. **Check the new app on the phone** · You. Once it is installed:
   - run the six zone-editor checks in pull request 113: drawing a shape, decoys, the West End ring, a decoy that waits two minutes after its sync, and VoiceOver;
   - turn "Publish while live" off and start a trip: the Blog tab shows the homepage with HELD, and the trip has no page until it ends. The trip publishes when it ends, so name it as you want it shown, or unpublish it afterwards;
   - record a 20-second video and send it: the capture screen shows "Preparing video…", the Outbox shows the upload and then sent, and the clip plays on its trip page. Pull request 123 lists the other upload checks, such as leaving the app or locking the phone during an upload;
   - on a `test-` trip, move a note to another time and a photo to another place, and try a spot inside a privacy zone, as pull request 137 lists;
   - on `test-` trips, release a held trip from the website and see the Blog tab open its page with LIVE, and delete an active trip from the website and see the phone stop it with one "Trip deleted" alert, as pull request 140 lists.

## Privacy and security

1. **Drop `blob:` workers from the Content-Security-Policy** · Claude. `worker-src` and `child-src` in web/src/securityHeaders.ts allow `blob:` because MapLibre GL 5, which production serves until the web deploy after the real-trip test, starts its map workers from blob: URLs. MapLibre GL 6 loads its worker from a file on the site. Finished when production serves MapLibre 6 and both directives are `'self'` alone, with securityHeaders.test.ts and the blob: worker test in web/e2e/csp.spec.ts changed to match.

## The iPhone app

1. **Apple Watch workouts** · Claude. The server accepts a `workout` event and shows it on trip pages, and the app never sends one. The app imports the workouts the watch records during a trip, each as a card, with its GPS route added to the trip's line where the phone has no fixes of its own. Route points pass the same filters as the phone's fixes (trip span, pauses, privacy zones). Workouts outside a trip are skipped. Finished when the import is merged and the first `just flash` with HealthKit has run with you present: Xcode creates the app's own signing profile, and you allow Health access on the phone.
2. **Prepare videos after the capture screen closes** · Claude. "Preparing video…" holds the capture screen until the 720p conversion ends, which may take several seconds for a minute of 4K. Finished when the phone's timings are known and, if the wait is long, the screen closes at Send while the Outbox shows the conversion.
3. **A capture saved as its trip is deleted becomes a stray** · Claude. The app stamps a capture's trip when it is saved. If the phone learns that the active trip was deleted while a capture screen is open, the capture is saved with no trip, sent, and published among the homepage's strays. Finished when such a capture stays with the deleted trip, with a test. Pull request 121 changes the same capture screens.

## Backfill past places

1. **Backfill choices** · Decide. The questions at the end of [BACKFILL_PLAN.md](docs/plans/BACKFILL_PLAN.md).
2. **Build the backfill** · Claude. Add past trips from memory, from photo folders on the laptop (staged by Claude, posted through a web importer), or from the iPhone photo library. Design and order of work: [BACKFILL_PLAN.md](docs/plans/BACKFILL_PLAN.md).

## Editing trips

1. **Delete a whole trip** · Claude. The server half (`trip_delete`, pull requests 122 and 139) is merged and deploys after the real-trip test, and a phone stops a trip deleted elsewhere (pull request 140). Left: a Delete action on the website and in the app, refused for a live trip, and the trip's local copy on the phone. Finished when the owner can delete an ended trip from the website and from the phone.
2. **Edit and delete strays from the homepage** · Claude. Owner mode edits and deletes on trip pages only. The homepage's stray captures have no buttons, and the atlas cuts their text to 200 characters, so an edit there needs the full text first.
3. **The phone does not learn of edits made on the website** · Claude. The Outbox keeps the text, time and place the phone sent, and the website can now change all three. A later edit on the phone starts from the phone's copy, and its text wins, because revisions are ordered by the editing device's clock. Finished when the phone shows the text, time and place the server has, and an edit on the phone starts from them.
4. **Owner mode keeps a deleted question's reply until the next fetch** · Claude. Since pull request 139 the server deletes a `@bot` reply with its question, and `applyChanges` in web/src/lib/ownerChanges.ts still hides only the question, so the reply stays on the owner's page until it next fetches `data.json`. Finished when owner mode hides the reply with its question, with a test.
5. **A refused edit stays on the phone** · Claude. When the server refuses an `event_edit`, the app shows its reason under "Edits and deletions" and keeps the new text, time or place, so the phone's copy no longer matches the page. Finished when a refused edit puts the phone's copy back, or offers to, with a test.
6. **Remove place for a place the route lends** · Claude. `data.json` gives an event's coordinates without saying whether they are its own or lent by the route (services/publisher/src/source.ts), so the website's edit dialog offers Remove place for both. On a lent place the edit changes nothing, and the status line says so after three minutes. Finished when `data.json` marks a lent place and the dialog offers Remove place only for an event's own place.
7. **A time picked on the iPhone may land on the minute** · Claude. The website's edit dialog reads a time without seconds as :00 seconds, because Chromium writes 10:30:00 as `10:30`. A picker that sets whole minutes, as Safari on the iPhone may, then puts every moved event at :00 seconds, and touching the picker and putting the same minute back counts as a change. The app keeps the event's own seconds. Finished when the Blog tab has been checked, and, if its picker sets whole minutes, the website keeps the event's own seconds there, with a test.
8. **A question holds the page while its request runs** · Claude. After Publish now, Unpublish or Delete, the website's dialog waits for the API, for up to 35 seconds on a weak connection. Cancel is off meanwhile, and the page behind does not scroll. Finished when the dialog can be closed during the request and the page then reports the outcome, with a test.

## Upkeep

1. **Major upgrades** · Claude. Node 22 on Lambda reaches end of life in April 2027. Plan: [MAJOR_UPGRADES_PLAN.md](docs/plans/MAJOR_UPGRADES_PLAN.md). The Flink job's source already builds on 2.3; the switch itself waits until no trip is live, and `flink-ci` should then build the JAR too (`./gradlew test shadowJar`), with the docs that name its command.
2. **Self-hosted Kafka** (`kafkaMode=selfhost`) · Decide. Specified in the PRD; the code throws an error. The Basic cluster costs $1 to $8 a month, so there is little to save.
3. **The player tests in Safari's engine on CI** · Claude. The browser tests of voice note and video requests (web/e2e/media.spec.ts) skip WebKit on Linux, which plays media through GStreamer, so CI runs them in Chromium alone. They pass in WebKit on a Mac. Finished when web-ci runs them in WebKit on a macOS runner.
4. **Lucid pages behind their sources** · Claude. Four Lucid originals lack recent changes to their `.mmd` sources: c4-containers, story-fanout and stack-graph still say that the graph-writer forwards every record to `wos.graphed.v1` after it is stored, though a `trip_delete` goes first, and the test map lacks the rows that pull request 143 changed. Finished when the Lucid pages match the sources in docs/diagrams/src.

## Look and feel

1. **Polish the UI** · Decide. Candidates and where the code is: [UI_POLISH.md](docs/plans/UI_POLISH.md).

## Claude and MCP

1. **Let Claude write to trips through MCP** · Decide. Owner-only tools to add notes, link events and import photos, all going through `/v1/produce`. `@bot` would also gain access to the graph.
2. **Other model providers for the app** · Decide. Plan: [APPLE_FOUNDATION_MODELS_PROVIDERS.md](docs/plans/APPLE_FOUNDATION_MODELS_PROVIDERS.md).

## Without a schedule

1. **Identity-provider sign-in** · Decide. Plan: [AUTH_IDP_PLAN.md](docs/plans/AUTH_IDP_PLAN.md).
2. **Native OIDC resources for CI** · Decide. Plan: [CI_OIDC_NATIVE_MIGRATION.md](docs/plans/CI_OIDC_NATIVE_MIGRATION.md).
3. **Ideas from PRD §14** · Decide. Comments, inReach tracking, GPX export, offline maps.
4. **setup-gradle v6** · Decide. `flink-ci.yml` and `flink-deploy.yml` use `gradle/actions/setup-gradle@v5`, which runs on Node 24 but has had no release since February 2026. Finished when both workflows use the chosen version and `flink-ci` passes.

   Background:
   - **setup-gradle** caches the Gradle User Home between runs: the dependencies and the Gradle version that `./gradlew` downloads. Without it, each Flink build and deploy downloads them again.
   - **v6's default caching** is a proprietary component under Gradle's Terms of Use, free for public repos. v5, and v6's `basic` cache provider, are MIT licensed.

   Options:
   1. **Stay on v5.**
      - Pros: caching as before, under the MIT license.
      - Cons: no fixes are coming, so a change to the runners can break it with no release to move to.
   2. **v6 with its default caching.**
      - Pros: the maintained version, with its full caching.
      - Cons: using it accepts Gradle's Terms of Use, which Gradle can change.
   3. **v6 with `cache-provider: basic`.** It caches `~/.gradle/caches` and `~/.gradle/wrapper` with `actions/cache` in place of the action's own caching.
      - Pros: the maintained version, under the MIT license.
      - Cons: after any change to a build file, such as a dependency bump, the next run downloads every dependency again, and the cache is one larger entry that restores more slowly than the default.

   Recommended: option 3, because it keeps a maintained action without new terms, and the Flink build files rarely change, so the plainer cache costs little.

5. **Merge only pull requests that are current with main** · Decide. `main` has no branch protection or ruleset, and CI on a pull request does not run again when main moves. Two pull requests that pass alone can turn main red together, as pull requests 103 and 105 would have through the Playwright harness check. Finished when the chosen rule is set on GitHub, or the item is dropped.

   Background:
   - **A ruleset** on `main` can require named CI checks to pass on a branch that is up to date with main before GitHub allows the merge.
   - **Path filters.** Each CI workflow runs only for the folders it covers, such as `web · CI` for web/. A required check that a pull request does not trigger never reports, and the merge waits for it, so a ruleset needs one job that always runs and reports the result of the others.
   - **Who merges.** Several Claude sessions merge pull requests into this repository, sometimes on the same day.

   Options:
   1. **A ruleset with one required check that sums up CI, on branches kept up to date.**
      - Pros: main stays green; a clash between two pull requests shows on the second one before it merges.
      - Cons: a small workflow to add and keep; each merge that follows another waits for an update of the branch and a fresh CI run, 1 to 15 minutes.
   2. **Leave main open.** Before each merge, main is merged into the branch and its CI runs again, by hand.
      - Pros: nothing to build or keep, and a day of many merges stays fast.
      - Cons: a missed step breaks main until the next CI run on main shows it.

   Recommended: option 1, because several sessions merge into main and a fresh CI run costs less than a red main.
6. **Write `trips/index.json` with a condition** · Claude. The publishers' upsert and takedown in services/publisher/src/core.ts, and `removeFromTripsIndex` in services/api/src/trips.ts, read the trips index and write it back with no condition, so a publish of one trip that reads it just before another trip's takedown can write the hidden or deleted trip back. The atlas is already written with `If-Match`. Finished when every write of the index is conditional on the ETag it read and retries on a 412, with a test.
7. **Check a whole batch before any ledger write** · Claude. `POST /v1/produce` writes each event's ledger rows as it goes, so a batch refused at a later event leaves the earlier events' rows behind. A `trip_delete` among them leaves its tombstone, which hides the trip before the delete is accepted. The app then sends the batch's events one at a time, and the ledger tracks which events reached Kafka, so nothing is lost. Finished when services/api/src/produce.ts validates every event of a batch before it writes anything, with a test.
8. **`just publish --atlas` can list a trip before its `trip_start`** · Claude. `rebuildAtlas` in services/publisher/src/atlas.ts lists every trip in the graph and skips only withheld ones. A trip whose note reached the graph before its `trip_start` has no withheld reason yet, so a rebuild in that moment puts it on the atlas under its id, even when its `trip_start` holds it until it ends. The live-publisher waits for the `trip_start` instead. Finished when the rebuild leaves out a trip that has neither a stored `trip_start` nor a final-pass publish, with a test.
9. **MCP reads the ledger with its own scan** · Claude. `createLedgerWithheldTripSource` in services/mcp/src/hiddenTrips.ts runs its own projected Scan of the ledger's STATE rows. `readTripStates` in services/shared, which the trips API uses, does the same read. Finished when MCP reads through `readTripStates` and its tests pass.

## Done recently

- 2026-12-23 · On a phone the timeline of a live trip has the full width, with the LIVE pill below it. The pill used to cover Next, and Prev was cut off
- 2026-12-23 · In the app's Blog tab the buttons at the end of the edit dialog stay above the tab bar, where a tap on Save or Cancel used to reach the bar instead. A field that the keyboard would cover scrolls into view
- 2026-12-23 · A swipe over the small map in the website's edit dialog scrolls the dialog, where it used to give the event another place. Two fingers move the map, and a pinch keeps the place
- 2026-12-23 · Re-publish of a hidden or held trip asks first, in the homepage's list and on the trip's own page, and a double-tap on it no longer confirms by accident
- 2026-12-23 · Owner mode on the website can save: the API refused every insert, edit and delete, because the page sent the event as a file. The browser tests now read the form with the API's own parser
- 2026-12-23 · The browser tests of owner-mode edits, deletes and inserts run in WebKit too, the engine of the app's Blog tab
- 2026-12-23 · A web deploy keeps the scripts of earlier builds and has browsers check the page for changes on each load, so a page kept from before a deploy still works
- 2026-12-23 · The footer of a trip page lists the published trips alone, without the two sample trips, one of which read as live
- 2026-12-23 · A trip page or homepage that fails to load tells a visitor to reload it, and a trip page links to the homepage instead of to the sample trips
- 2026-12-23 · `just diagrams` renders the architecture diagrams the same way every time, so a changed SVG means a changed source, and the test map lists the app's newer test suites
- 2026-12-22 · The app asks the server about its trips: the Blog tab opens a held trip's page once the trip is released, and a trip deleted on another device stops recording and shows as deleted in the Outbox (merged; installed after the backend deploy)
- 2026-12-22 · Deleting a question to `@bot` deletes its reply, also a reply stored before the question or by an older version, and a deleted trip's page comes down while the graph is paused (merged; deploys after the real-trip test)
- 2026-12-22 · In owner mode the website can move an event to another time or place: the time at the trip's own UTC offset, the place on a small map or as typed coordinates (merged; deploys after the real-trip test, after the backend)
- 2026-12-22 · The site sends a Content-Security-Policy and three other security headers from CloudFront, and a browser test fails on any violation of the policy, in Chromium and WebKit (merged; deploys after the real-trip test)
- 2026-12-22 · The app can move an event to another time or place, offering only what the server allows and refusing a spot inside a privacy zone that hides locations (merged; installed after the backend deploy)
- 2026-12-22 · MCP withholds every trip from friends and anonymous callers when the list of trips they may see is missing (merged; deploys after the real-trip test)
- 2026-12-22 · In owner mode the homepage lists hidden and held trips, each with Re-publish, from a new owner-only `GET /v1/trips` (merged; deploys after the real-trip test)
- 2026-12-22 · The publisher remembers a voice note or video it refused and skips its download on later publishes, and removes a stale copy only if it is unchanged (merged; deploys after the real-trip test)
- 2026-12-22 · An `event_edit` can give an event a new time or place, and the graph's chains, the pages and MCP follow (merged; deploys after the real-trip test)
- 2026-12-22 · A CloudWatch dashboard, `wos-overview`, shows the pipeline; the API writes an access log that `just trace` reads; a saved Logs Insights query, `WosTrace`, follows one event; and failing live-publisher rebuilds raise an alarm (merged; deploys after the real-trip test)
- 2026-12-22 · MCP answers `query_graph` for the owner token only, and withholds held trips and trips without a ledger row from friends and anonymous callers, in `graph://stats` too (merged; deploys after the real-trip test)
- 2026-12-22 · Backend and web CI run when only the root `package.json` or `package-lock.json` changes
- 2026-12-22 · A `trip_delete` event removes a whole trip from the graph, its page, the homepage, the atlas and MCP, and keeps it in the archive (merged; deploys after the real-trip test)
- 2026-12-22 · The website runs MapLibre GL 6, and a web deploy keeps the map worker files of earlier builds, so a page left open across a deploy keeps its map (merged; deploys after the real-trip test)
- 2026-12-22 · The site loads a trip's files only from its own origin, and a browser test fails when its page sends a request to the production site or API
- 2026-12-22 · Trip pages and the homepage play videos from a cleaned copy, with the clip's cover art as the poster; a clip the cleaner refuses shows as a text card (merged; deploys after the real-trip test)
- 2026-12-22 · A failed media publish deletes a stale copy only if a read just before the delete still finds it stale, and publishes a current copy that another publisher stored meanwhile (merged; deploys after the real-trip test)
- 2026-12-22 · The app sends files over 4 MB through an upload link that keeps going in the background, and prepares videos as 720p H.264 clips of up to a minute (merged; installed after the real-trip test)
- 2026-12-22 · `just trace <eventId>` follows one event through the logs of every stage, joined by the API request id (merged; deploys after the real-trip test)
- 2026-12-22 · The website's owner mode edits text and deletes events on trip pages; a change shows at once, and the page says when the public copy has caught up
- 2026-12-22 · The app's Settings has a "Publish while live" switch: a trip started with it off sends `publishWhileLive: false`, and the Blog tab shows the homepage with HELD until the trip ends (merged; installed after the real-trip test)
- 2026-12-22 · A trip whose `trip_start` carries `publishWhileLive: false` has no page and no homepage or atlas entry until it ends or the owner re-publishes it, and MCP withholds it from friends (merged; deploys after the real-trip test)
- 2026-12-22 · Trip pages play voice notes and videos that have a published file, and show a voice note's transcript
- 2026-12-22 · Voice notes publish as a cleaned audio file with their transcript (merged; deploys after the real-trip test)
- 2026-12-22 · The app's zone editor draws shapes of up to 100 points and sets decoys; the phone drops positions in a decoy zone until two minutes after the server has the zone (merged; installed after the real-trip test)
- 2026-12-22 · Deleting a location point inside a stay removes the stay from the page and from MCP (merged; deploys after the real-trip test)
- 2026-12-22 · The page of a hidden trip offers the owner Re-publish and shows the trip once it is back
- 2026-12-22 · The app stops location tracking when a trip is paused or ended, gives pause, resume and end markers a place more often, and closes capture screens at once while offline
- 2026-12-22 · A batch upload can carry attachments: each item names a file sent ahead through an upload link (`POST /v1/uploads`)
- 2026-12-22 · `@bot` signs in to Anthropic through AWS workload identity federation, with no API key
- 2026-12-22 · The Flink job's source builds and passes its tests on Flink 1.20, which production runs, and on 2.3. A test pins the operator ids that a snapshot restores by
- 2026-12-22 · A trip page and the homepage catch up within about two minutes of the last event of a burst: a one-minute schedule finishes the rebuilds that the 45-second limit skipped
- 2026-12-22 · Unpublish on the website asks in a dialog drawn by the page, so it works in the app's Blog tab
- 2026-12-22 · Photos load on a trip page opened from the app's Blog tab (`/?trip=trips/<id>`) or from the footer's list of trips
- 2026-12-22 · Every action in the workflows runs on Node 24: `setup-node` v7, `setup-java` v6, `configure-aws-credentials` v6 and `setup-gradle` v5
- 2026-12-22 · Every Lucid diagram page matches its Mermaid file, including the Confluent deploy path, the dependency-check panel, the eight alarms and a new page for the observability stack. Each `.mmd` file's first comment names its Lucid document by title and id
- 2026-12-22 · The Kafka cluster's Terraform runs from GitHub Actions (`confluent-deploy.yml`), signed in to Confluent as the project's identity pool from cloud-account-foundry; no Confluent key is stored
- 2026-12-21 · Pages and the homepage no longer miss the newest event: the live-publisher reads `wos.graphed.v1`, which the graph-writer fills after each write, and a replay needs no republish
- 2026-12-21 · Packages updated, including sharp 0.35 for its security fixes
- 2026-12-21 · `just flash` finds the phone with Xcode 27
- 2026-12-21 · A test note reached the server and the homepage
- 2026-12-21 · iPhone app reinstalled
- 2026-12-19 · The graph refuses duplicate events when graph-writer runs overlap
- 2026-12-19 · Flink handles old trips in any order and finds stays while the phone is silent. A stay at the edge of a privacy zone stays private
- 2026-12-19 · Owner mode on the website can call the API
- 2026-12-19 · Small cleanups: replay, deploy permissions, bot limit, secrets, zone validation, "live now" trips
- 2026-12-19 · `just bootstrap-deploy-core` keeps the Kafka address
- 2026-12-19 · `just import-photos` reads HEIC and checks every photo before uploading
- 2026-12-19 · Privacy zones changed offline are kept and sent later
- 2026-12-19 · The app resends unsent events by itself
- 2026-12-19 · Taking a trip down finishes and clears the photo cache
- 2026-12-19 · Edit the text of an event, or delete it, after posting
- 2026-12-19 · Kafka, the graph and the triggers are checked every 30 minutes, and every alarm sends email
- 2026-12-19 · Photos from the library keep their own date and place
- 2026-12-19 · A repeated `trip_start` no longer resets the trip
- 2026-12-19 · Graph rebuilt from S3
- 2026-12-19 · Kafka and the graph connected, everything redeployed
- 2026-12-19 · GitHub can deploy again
- 2026-12-19 · Pause and resume a trip
- 2026-12-19 · The Anthropic key works: `@bot` answered the replayed notes
- 2026-12-19 · New AuraDB instance
- 2026-12-19 · New Kafka cluster, managed by Terraform
