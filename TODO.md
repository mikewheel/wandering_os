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
   - the backend deploy, then the website deploy, of what has merged since, with the checks that pull requests 142, 146, 151, 158, 159 and 161 list;
   - `flink-deploy.yml` between trips, so that Flink stops counting a `trip_delete` as activity;
   - `just flash` with the app changes that have merged since, with the checks that pull request 153 lists.

   Finished when they pass and the three test trips are deleted.

## Privacy and security

1. **Drop `blob:` workers from the Content-Security-Policy** · Claude. `worker-src` and `child-src` in web/src/securityHeaders.ts allow `blob:` because MapLibre GL 5 starts its map workers from blob: URLs. Production serves MapLibre GL 6, which loads its worker from a file on the site, and the website of 2026-12-22 needs `blob:` while going back to it stays possible. Finished when both directives are `'self'` alone, with securityHeaders.test.ts and the blob: worker test in web/e2e/csp.spec.ts changed to match.

## Live pages

1. **A backlog that arrives late is stored one fix at a time** · Claude. The graph-writer (services/graph-writer/src/runs.ts) stores a run of location fixes in one go only at the end of a trip. When a newer event is already in the graph, such as a note added on the website while the phone had no signal, each fix of the backlog is put in its place by itself, which takes about 0.4 s. A backlog of 1,000 fixes then takes about seven minutes. Finished when a run of late fixes is stored in a few round trips too, with both chains still right, or the item is dropped.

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
5. **The battery saver for stops never lasts** · Decide. When the phone has been still for five minutes, the app stops recording positions and waits for movement, which the code calls camping (LocationStreamEngine.swift). iOS usually answers that wait at once with the last position it knows, the app takes it for movement, and recording goes on. So camping saves no battery, and the question it leads to after a night's stay cannot come. Finished when the app does what PRD §4.3 says about a stop, with a test.

   Background:
   - **Recorded positions** make the trip's line. iOS pauses them by itself while the phone is at rest and goes on when it moves, which saves battery without camping.
   - **Camping** waits for iOS to report a move of 500 metres or more, which costs next to no battery. The app also listens for walking and driving, but iOS passes that on only while the app is awake.
   - **The question after a night's stay** offers a privacy zone around the place, so that positions at a hotel or at a friend's home never leave the phone. It needs a camp of more than six hours.

   Options:
   1. **Remove camping.** The pause that iOS makes stays, and the question comes after a night without movement.
      - Pros: the line goes on with the first metres after a stop, as it does now; the question works; less code.
      - Cons: a long rest may use more battery than camping would. Nobody has measured it.
   2. **Make camping last.** The app ignores the position that iOS sends at the start.
      - Pros: the least battery at every stop; the question works.
      - Cons: after each stop of five minutes the line can lack the next 500 metres.
   3. **Camp only after an hour of rest.**
      - Pros: a night costs next to no battery, and the line stays whole after a short stop; the question works.
      - Cons: after a long rest the line can still lack the first 500 metres; two ways to wait have to be kept working.

   Recommended: option 1, because iOS already pauses at rest and a whole line is what a trip is recorded for. The battery use on your next trip shows whether that is enough.

6. **Nothing says that tracking has stopped** · Decide. When you swipe the app closed during a trip, iOS does not start it again for the next position. The trip's line has a gap until you open the app, and the phone gives no sign of it. Finished when the chosen behavior works, with a test.

   Background:
   - **Tracking** goes on while other apps are in front, and iOS starts the app again when it has ended the app itself. After a swipe in the app switcher it waits until you open the app.
   - **A notification** can be planned ahead: iOS shows it at its time, also when the app no longer runs. The app has to ask once for the permission to send notifications.

   Options:
   1. **A notification ten minutes after a swipe.** While it tracks, the app keeps moving a planned "Tracking has stopped. Open the app to go on." ten minutes ahead, and takes it back when the phone comes to rest.
      - Pros: a gap stays short.
      - Cons: one more permission; a swipe while the phone is at rest still goes unnoticed.
   2. **Leave it.**
      - Pros: nothing to build, and no notification that could come by mistake.
      - Cons: a gap lasts until you happen to open the app.

   Recommended: option 1, because a swipe is easy to make and a missed part of the line cannot be recorded later.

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

## Done recently

- 2026-12-23 · A reply of `@bot` about a question or trip you deleted no longer comes back when the app is installed anew, and the bot leaves a question unanswered that you deleted before its turn
- 2026-12-23 · A page that is built while the graph is paused takes about ten seconds instead of two minutes: a publish gives up on the graph after five to eight seconds, and it reads the archived events twenty-five at a time
- 2026-12-23 · On a phone the whole popup of a stray capture shows on the homepage's map, with Edit and Delete in view and the basemap menu clear of it, and a tap in the list brings the map onto the screen
- 2026-12-23 · In the website's edit dialog on an iPhone the Time field keeps to its column, the map credit starts folded, "Use two fingers" no longer covers a correct gesture, and the arrows above the keyboard stay in the dialog
- 2026-12-23 · The arrow keys move through a trip page's events as soon as the page shows
- 2026-12-23 · An email arrives when a publish from the website or the app has failed three times and Lambda gives up on it. Before, only the function's log showed it
- 2026-12-23 · The tests that run against a Neo4j of your own remove what they wrote, so a second run on the same graph passes, and the tests against a container have two minutes each, also on a busy machine
- 2026-12-23 · The alarm on failing page rebuilds also fires when the live-publisher does not start, as after a deploy with a broken bundle, or runs out of memory, and the dashboard lists such runs of every function
- 2026-12-23 · CI also runs when a change touches only `bootstrap/`, the `justfile`, `tsconfig.base.json` or the API's form parser, and the test that runs a `just` recipe is no longer skipped there
- 2026-12-23 · The app deletes a trip that has ended, from its section in the Outbox, after a question that names it and counts its events
- 2026-12-23 · A capture saved after its trip was deleted stays on the phone with that trip. Before, it went out without a trip and showed among the homepage's stray captures
- 2026-12-23 · MCP leaves out the altitude and accuracy of an event inside a privacy zone. Before, `get_event` gave them out beside the empty place or the decoy
- 2026-12-23 · Of the events outside every trip, MCP shows friends the stray captures that the homepage shows, and as much of each. Before, it also gave out a location
- 2026-12-23 · In MCP a timeline neither loses nor repeats an event between two pages, a route keeps its last point, and a query of the owner returns nothing of a trip that is deleted while it runs
- 2026-12-23 · MCP and the trips API read trips and deletes from the ledger through one reader, and the smoke test after a deploy fails when MCP does not return its event
- 2026-12-23 · A live page keeps up with a fast drive: the graph-writer stores 25 location fixes in 0.35 s, where they took 25 s, and a note or photo in 0.3 s, where it took 0.9 s
- 2026-12-23 · A trip taken down while another trip, its own page or the homepage map is being written stays down. Before, a write that had read the list earlier could put it back
- 2026-12-23 · The API checks every event of a request before it stores any of them, so a refused batch leaves nothing behind, and it stores event ids in lower case, so the file of a deleted photo leaves the site however its id was written
- 2026-12-23 · `just publish --atlas` leaves out a trip whose start has not arrived, which may still hold the trip until it ends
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
