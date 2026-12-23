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
| iPhone app | New version installed 2026-12-23, not yet tried on a trip. |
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
2. **Check the new app on the phone** · You. The phone has had the new version since 2026-12-23:
   - run the six zone-editor checks in pull request 113: drawing a shape, decoys, the West End ring, a decoy that waits two minutes after its sync, and VoiceOver;
   - turn "Publish while live" off and start a trip: the Blog tab shows the homepage with HELD, and the trip has no page until it ends. The trip publishes when it ends, so name it as you want it shown, or unpublish it afterwards;
   - record a 20-second video and send it: the capture screen shows "Preparing video…", the Outbox shows the upload and then sent, and the clip plays on its trip page. Pull request 123 lists the other upload checks, such as leaving the app or locking the phone during an upload;
   - on a `test-` trip, move a note to another time and a photo to another place, and try a spot inside a privacy zone, as pull request 137 lists;
   - on a `test-` trip, release a held trip from the website and see the Blog tab open its page with LIVE, as pull request 140 lists.
3. **The production checks that wait for your trip** · Claude. The backend and the website can go back to their versions of 2026-12-22 until the archive holds an event that the old version cannot read: a `trip_delete`, or an edit that changes only a time or a place. Such an edit of yours, on the website or the phone, ends that too. Left until after the trip:
   - the `trip_delete` steps in pull requests 122, 124, 139 and 140, and a delete of the three hidden trips the checks left: `test-held-202612230707`, `test-live-202612230901` and `test-move-202612230643`, which has no `trip_start` and so is missing from the owner list;
   - an edit of a time alone and of a place alone, on the website;
   - the backend deploy, then the website deploy, of what has merged since, with the checks that pull requests 142, 146 and 151 list;
   - `flink-deploy.yml` between trips, so that Flink stops counting a `trip_delete` as activity;
   - `just flash` with the app changes that have merged since, with the checks that pull request 153 lists.

   Finished when they pass and the three test trips are deleted.

## Privacy and security

1. **Drop `blob:` workers from the Content-Security-Policy** · Claude. `worker-src` and `child-src` in web/src/securityHeaders.ts allow `blob:` because MapLibre GL 5 starts its map workers from blob: URLs. Production serves MapLibre GL 6, which loads its worker from a file on the site, and the website of 2026-12-22 needs `blob:` while going back to it stays possible. Finished when both directives are `'self'` alone, with securityHeaders.test.ts and the blob: worker test in web/e2e/csp.spec.ts changed to match.
2. **MCP gives out a location captured outside every trip** · Claude. `where_at` in services/mcp/src/server.ts answers with events that belong to no trip, to anyone. The website shows such notes and photos as stray captures and leaves out a `location`, so MCP tells friends of a place the site does not publish. Privacy zones still apply. The graph holds one such event, from 2026-07-04. Finished when friends and anonymous callers get from `where_at` what the homepage shows, with a test.

## Live pages

1. **A live page falls behind on a fast drive** · Claude. The graph-writer (services/graph-writer/src/writer.ts) stores one event at a time, each in about ten round trips to the graph in Belgium, which takes 0.9 s. A note or photo waits for the location fixes sent before it, and only then do the page's own 45-second wait and one-minute schedule begin. A walk stays well within that rate. A drive above about 50 km/h (30 mph) with the default Stroll profile, a fix every 12 m, sends fixes faster than they are stored. Transit, a fix every 100 m, keeps up at any speed on a road. A backlog of 1,000 fixes, as after hours without signal, takes a quarter of an hour. Finished when a batch of fixes is stored in a few round trips, with both chains still right for late events, and a test trip in production shows the new rate.

## The iPhone app

1. **Apple Watch workouts** · Claude. The server accepts a `workout` event and shows it on trip pages, and the app never sends one. The app imports the workouts the watch records during a trip, each as a card, with its GPS route added to the trip's line where the phone has no fixes of its own. Route points pass the same filters as the phone's fixes (trip span, pauses, privacy zones). Workouts outside a trip are skipped. Finished when the import is merged and the first `just flash` with HealthKit has run with you present: Xcode creates the app's own signing profile, and you allow Health access on the phone.
2. **Prepare videos after the capture screen closes** · Claude. "Preparing video…" holds the capture screen until the 720p conversion ends, which may take several seconds for a minute of 4K. Finished when the phone's timings are known and, if the wait is long, the screen closes at Send while the Outbox shows the conversion.
3. **Tracking stays off after the app is closed during a trip** · Claude. Swiping the app closed, a restart of the phone, or iOS ending the app stops location tracking, and the next launch leaves it off: only the "Track location" switch and Resume start it (LocationStreamEngine.swift). The trip's line then has a gap until someone notices. Finished when a launch during an active, unpaused trip starts tracking again if it was on, with a test, and iOS may relaunch the app in the background for it.
4. **Small faults of the Outbox and the Inbox** · Claude. Finished when each is fixed, with a test where one can catch it:
   - `@bot`'s replies about a deleted trip stay in the Inbox;
   - after Cancel on the swipe-delete of a trip's only unsent event, the trip's section stays in the Outbox without a row until the list refreshes;
   - on iOS 26 the toolbar cuts "3 pending" to "3 pe…";
   - a photo or voice note of up to 4 MB that waits for the network shows "Sending…" and cannot be cancelled, except by deleting it;
   - a batch of edits or deletions that the server keeps answering with a 5xx ends each automatic pass it is part of, so the notes and photos wait for a pass without it.

## Backfill past places

1. **Backfill choices** · Decide. The questions at the end of [BACKFILL_PLAN.md](docs/plans/BACKFILL_PLAN.md).
2. **Build the backfill** · Claude. Add past trips from memory, from photo folders on the laptop (staged by Claude, posted through a web importer), or from the iPhone photo library. Design and order of work: [BACKFILL_PLAN.md](docs/plans/BACKFILL_PLAN.md).

## Editing trips

1. **The bot's reply to a deleted stray question** · Claude. On the homepage a deleted question to `@bot` leaves at once, and its reply stays among the strays until the page reads an atlas built after the delete, because the atlas does not say which question a reply belongs to. The question before a delete does not mention the reply either, on the homepage and on trip pages. Finished when both leave together and the question names the reply, with tests.
2. **The phone does not learn of edits made on the website** · Claude. The Outbox keeps the text, time and place the phone sent, and the website can now change all three. A later edit on the phone starts from the phone's copy, and its text wins, because revisions are ordered by the editing device's clock. Finished when the phone shows the text, time and place the server has, and an edit on the phone starts from them.
3. **A refused edit stays on the phone** · Claude. When the server refuses an `event_edit`, the app shows its reason under "Edits and deletions" and keeps the new text, time or place, so the phone's copy no longer matches the page. Finished when a refused edit puts the phone's copy back, or offers to, with a test.
4. **A publish can put an old time or place back** · Claude. A publish reads the graph, and a time or place that was just edited reaches the graph seconds later, or only through `just replay` when the graph was paused. Re-publish pressed right after such an edit can write the old place over the new one, and an ended trip is not rebuilt again. Finished when a publish applies the edits in the ledger (`REV#` rows) to what it reads, with a test.
5. **An edit or delete while the graph is paused** · Claude. AuraDB pauses after 3 days without use. A photo or note deleted meanwhile stays on its page until `just replay`. After an edit of a deleted event's time or place, its page and MCP can also show a stay around it, or leave out one that remains, until the graph has the delete. Finished when the page follows the ledger while the graph is paused, and the API stores an event's capture time with its delete, with tests.
6. **A question holds the page while its request runs** · Claude. After Publish now, Unpublish or Delete, the website's dialog waits for the API, for up to 35 seconds on a weak connection. Cancel is off meanwhile, and the page behind does not scroll. Finished when the dialog can be closed during the request and the page then reports the outcome, with a test.
7. **Small faults of owner mode** · Claude. Finished when each is fixed, with a test:
   - the gear's Re-publish asks nothing on a page that was loaded before the trip was hidden elsewhere, so one tap publishes it again;
   - after Delete trip… in the gear, the page behind it still offers to edit the trip's cards, and a change that was waiting ends in the advice to Re-publish;
   - Enter held down on a confirm button counts again with each repeat, so a press that came too early still confirms;
   - when the API answers that a trip was deleted while a question is open, closing the question loses the focus;
   - the line that counts the changes the homepage lacks stays when a newer edit from the phone replaced the change;
   - after a delete, a stray that starts with a long link makes the homepage wider than a phone.

## Upkeep

1. **Major upgrades** · Claude. Node 22 on Lambda reaches end of life in April 2027. Plan: [MAJOR_UPGRADES_PLAN.md](docs/plans/MAJOR_UPGRADES_PLAN.md). The Flink job's source already builds on 2.3; the switch itself waits until no trip is live, and `flink-ci` should then build the JAR too (`./gradlew test shadowJar`), with the docs that name its command.
2. **Self-hosted Kafka** (`kafkaMode=selfhost`) · Decide. Specified in the PRD; the code throws an error. The Basic cluster costs $1 to $8 a month, so there is little to save.
3. **More memory for six API functions** · Claude. UploadsFn, ConsumeFn, ZonesFn, TripsFn, DependencyCheckFn and LiveFn use 114 to 120 MB of their 128 MB. Pull request 149 gives each 256 MB and waits for the backend deploy after your trip. Finished when they have it in production.
4. **A higher limit on Lambda runs** · You. The account may run 10 Lambda functions at once. The archive replay of 2026-12-19 reached that, and Lambda held back 171 runs. The phone's uploads share the same 10, so a full `just replay` during a live trip can delay them. Finished when you have asked for more under Service Quotas (Lambda, "Concurrent executions"), which is free, or decided that 10 is enough. GETTING_STARTED §17 says what to set afterwards.

## Look and feel

1. **Polish the UI** · Decide. Candidates and where the code is: [UI_POLISH.md](docs/plans/UI_POLISH.md).
2. **Small faults of the website on a phone** · Claude. Finished when each is fixed, with a test where one can catch it:
   - in the owner's popup of a stray capture the basemap menu covers the first line of the text, and a popup taller than the map loses its top on a small phone;
   - in the edit dialog, the Time field is 21 px wider than its column on iOS;
   - the map credit stays open over the edit dialog's small map until a drag folds it;
   - "Use two fingers to move the map" covers a correct two-finger drag when the second finger lands a moment late;
   - the arrows above the iPhone's keyboard leave an open dialog and reach the page's basemap menu;
   - an arrow key pressed within about a tenth of a second after a trip page draws is lost, on a computer too.

## Claude and MCP

1. **Let Claude write to trips through MCP** · Decide. Owner-only tools to add notes, link events and import photos, all going through `/v1/produce`. `@bot` would also gain access to the graph.
2. **Other model providers for the app** · Decide. Plan: [APPLE_FOUNDATION_MODELS_PROVIDERS.md](docs/plans/APPLE_FOUNDATION_MODELS_PROVIDERS.md).
3. **A stay can go missing between two pages of `get_timeline`** · Claude. The query in services/mcp/src/server.ts sorts a stay after the location point with the same time, and the next page's cursor starts past both, so a stay at the end of a page is left out. Pages of the default size lose none on the three July trips. Finished when the sort and the cursor use the same order, with a test.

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
9. **MCP reads the ledger with its own scan** · Claude. services/mcp/src/ledgerScan.ts reads the trips and the deleted events in one pass over the ledger, and `readTripStates` in services/shared, which the trips API uses, reads the trips. Finished when one reader serves both without a second scan for MCP, or the item is dropped.
10. **An id in upper case keeps a deleted event's files public** · Claude. `revisionOf` in services/shared/src/revisions.ts lowers the case of the id an `event_delete` names, and the envelope keeps the case of an event's own id. A photo sent with an upper-case id stays public after its delete. The app and the import tools send lower case. Finished when the envelope lowers the id too, with a test.

## Done recently

- 2026-12-23 · The app deletes a trip that has ended, from its section in the Outbox, after a question that names it and counts its events
- 2026-12-23 · A capture saved after its trip was deleted stays on the phone with that trip. Before, it went out without a trip and showed among the homepage's stray captures
- 2026-12-23 · MCP leaves out a deleted event, the bot's reply to it and the stays around it within about a minute of the delete, also while the graph is paused
- 2026-12-23 · The type checks and tests run on TypeScript 7, Vitest 5 and jsdom 31. The type check of all workspaces takes three seconds, where it took half a minute
- 2026-12-23 · In owner mode the website deletes a whole trip that has ended, after a question that names it, and the homepage edits and deletes stray captures
- 2026-12-23 · On the homepage's map the popup of a stray capture stays inside the map's lower edge on a phone
- 2026-12-23 · In owner mode the reply of a deleted `@bot` question leaves the page with it, Remove place shows only for a place of the event's own, and an event moved with the iPhone's time picker keeps its seconds
- 2026-12-23 · CI runs the browser tests of the voice note and video players in WebKit too, on a macOS runner, and on a Mac the Chromium tests draw their maps on the GPU
- 2026-12-23 · The website runs everything merged up to pull request 155 and the backend everything up to 144, checked in production with a live test trip and with saves from owner mode. The three July pages were published again, and "Maiden Voyage" plays its voice note
- 2026-12-23 · Four Lucid diagrams show what their sources in docs/diagrams/src show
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
- 2026-12-22 · The app asks the server about its trips: the Blog tab opens a held trip's page once the trip is released, and a trip deleted on another device stops recording and shows as deleted in the Outbox
- 2026-12-22 · Deleting a question to `@bot` deletes its reply, also a reply stored before the question or by an older version, and a deleted trip's page comes down while the graph is paused
- 2026-12-22 · In owner mode the website can move an event to another time or place: the time at the trip's own UTC offset, the place on a small map or as typed coordinates
- 2026-12-22 · The site sends a Content-Security-Policy and three other security headers from CloudFront, and a browser test fails on any violation of the policy, in Chromium and WebKit
- 2026-12-22 · The app can move an event to another time or place, offering only what the server allows and refusing a spot inside a privacy zone that hides locations
- 2026-12-22 · MCP withholds every trip from friends and anonymous callers when the list of trips they may see is missing
- 2026-12-22 · In owner mode the homepage lists hidden and held trips, each with Re-publish, from a new owner-only `GET /v1/trips`
- 2026-12-22 · The publisher remembers a voice note or video it refused and skips its download on later publishes, and removes a stale copy only if it is unchanged
- 2026-12-22 · An `event_edit` can give an event a new time or place, and the graph's chains, the pages and MCP follow
- 2026-12-22 · A CloudWatch dashboard, `wos-overview`, shows the pipeline; the API writes an access log that `just trace` reads; a saved Logs Insights query, `WosTrace`, follows one event; and failing live-publisher rebuilds raise an alarm
- 2026-12-22 · MCP answers `query_graph` for the owner token only, and withholds held trips and trips without a ledger row from friends and anonymous callers, in `graph://stats` too
- 2026-12-22 · Backend and web CI run when only the root `package.json` or `package-lock.json` changes
- 2026-12-22 · A `trip_delete` event removes a whole trip from the graph, its page, the homepage, the atlas and MCP, and keeps it in the archive
- 2026-12-22 · The website runs MapLibre GL 6, and a web deploy keeps the map worker files of earlier builds, so a page left open across a deploy keeps its map
- 2026-12-22 · The site loads a trip's files only from its own origin, and a browser test fails when its page sends a request to the production site or API
- 2026-12-22 · Trip pages and the homepage play videos from a cleaned copy, with the clip's cover art as the poster; a clip the cleaner refuses shows as a text card
- 2026-12-22 · A failed media publish deletes a stale copy only if a read just before the delete still finds it stale, and publishes a current copy that another publisher stored meanwhile
- 2026-12-22 · The app sends files over 4 MB through an upload link that keeps going in the background, and prepares videos as 720p H.264 clips of up to a minute
- 2026-12-22 · `just trace <eventId>` follows one event through the logs of every stage, joined by the API request id
- 2026-12-22 · The website's owner mode edits text and deletes events on trip pages; a change shows at once, and the page says when the public copy has caught up
- 2026-12-22 · The app's Settings has a "Publish while live" switch: a trip started with it off sends `publishWhileLive: false`, and the Blog tab shows the homepage with HELD until the trip ends
- 2026-12-22 · A trip whose `trip_start` carries `publishWhileLive: false` has no page and no homepage or atlas entry until it ends or the owner re-publishes it, and MCP withholds it from friends
- 2026-12-22 · Trip pages play voice notes and videos that have a published file, and show a voice note's transcript
- 2026-12-22 · Voice notes publish as a cleaned audio file with their transcript
- 2026-12-22 · The app's zone editor draws shapes of up to 100 points and sets decoys; the phone drops positions in a decoy zone until two minutes after the server has the zone
- 2026-12-22 · Deleting a location point inside a stay removes the stay from the page and from MCP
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
