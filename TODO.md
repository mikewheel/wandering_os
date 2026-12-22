# TODO

Open work in priority order: sections first, then items within each section. Each item names who does it: **You**, **Claude**, or **Decide** when a choice comes first. Last audit: 2026-12-21.

## Current state

| Part | State |
|---|---|
| Published site (travel.michaelwheeler.ai) | Works. Three trips from July. |
| API (`/v1/health`) | Works. Reports Kafka, graph and triggers as true. |
| Kafka | New Basic cluster on AWS us-east-1, created with Terraform. |
| Graph database (AuraDB) | New Free instance, rebuilt from S3. It runs in Belgium, about 90 ms per query from AWS. Free instances pause after 3 days without use and are deleted after 30 days paused. While it is paused, live pages wait for it. |
| MCP server, `@bot` | Work. |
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
   - an edited caption and a deleted photo on a live trip reach the page within a minute, and the photo's address stops working;
   - a trip can be paused and resumed;
   - a trip can be unpublished and republished from the phone and from the website.

## Live pages

1. **Pages lag after the last event of a burst** · Claude. The live-publisher skips a rebuild within 45 seconds of the previous one. If no event follows, a trip page waits for the next event, or for `trip_end`. Homepage strays mark the rebuild as pending, but the pending rebuild also waits for the next event of any kind.
   - Likely fix: a schedule that runs the live-publisher every few minutes to finish pending rebuilds, and a pending mark for trips like the one strays have. The schedule needs a row in PRD §16.1.
2. **A "publish while live" switch** · Claude. The app setting in PRD §9.3 that holds a trip's page until the trip ends. It is not built.

## The iPhone app

1. **Small app issues** · Claude. First because they affect every trip.
   - Location tracking keeps running after a trip ends, which drains the battery and records where you go afterwards.
   - A pause or trip end rarely carries a place, because it only reuses a fix from the last 60 s. Tracking gets none after 5 minutes of standing still.
   - Sending a photo or video while offline keeps its capture screen open until the network returns.
2. **Polygon and decoy privacy zones in the app** · Claude. The API and the `manage-privacy-zones` skill handle them today.
3. **Apple Watch workouts** · Decide. The server accepts a `workout` event and shows it on trip pages, and the app never sends one. Finished when the app imports the workouts recorded on the watch during a trip, in the form chosen below, or when the item is dropped.

   Background:
   - **HealthKit** is the store on the iPhone where the Apple Watch saves each workout: its kind, start, end and distance, and for an outdoor workout the GPS route. An app reads it after you allow each kind of data on a system sheet. iOS does not tell an app that you refused, so a refusal looks the same as having no workouts.
   - **The `workout` event** is the server's record of one workout, and every server part already handles it. On a trip page it is a card with a line such as "Ride · 55 min · 18.4 km", placed where the phone's track was when the workout started. The MCP server lists it with the trip's other events. Heart rate and calories would not be read.
   - **The watch's route** is the GPS line the watch records during an outdoor workout. The page already draws the phone's own track, so the route adds to the map only where the phone was not tracking, such as a run with the phone left behind. Its points are coordinates from a second device and need the same filtering by privacy zones, the areas around home and lodging whose coordinates never leave the phone.
   - **Signing.** `just flash` signs the app with a profile that covers every app of your Apple developer team. HealthKit needs a profile for this app alone, which Xcode creates in your developer account during the first `just flash` after the change. That needs the Mac online and Xcode signed in to your Apple ID. If it fails, the build stops and the phone keeps the app it has.

   Options:
   1. **Import workouts with their routes.** The app adds the workout card and adds the watch's route points to the trip's line where the phone has no fixes of its own. The server does not change.
      - Pros: a run or ride without the phone is drawn on the map and counted in the trip's distance.
      - Cons: about twice the work of option 2, and the added half can only be tested by a real workout on the phone. Two Health permissions. Watch coordinates leave the phone through new filtering code. A long route delays other page updates for several minutes. Where both devices tracked, the line can zig-zag and overstate distance.
   2. **Import workouts without routes.** The app adds the card only: kind, duration and distance at the workout's start time. The server does not change.
      - Pros: one Health permission. No new coordinates leave the phone. Everything except the read from HealthKit is unit-tested. Routes can be added later without changing what was sent.
      - Cons: a workout done without the phone has a card with no place and leaves a gap in the line. It still needs the signing change. A workout appears when the app is next opened, which can be minutes or hours after it ended.
   3. **Leave it.** The app stays as it is.
      - Pros: nothing to build or keep, no Health permission, signing unchanged.
      - Cons: a workout reaches a trip only as a note typed by hand, and the server's `workout` handling stays unused.

   Recommended: option 2, flashed after the real-trip test, because it puts the workout on the trip for one permission and no new coordinates, and the route can follow if runs without the phone turn out to matter.

## Backfill past places

1. **Backfill choices** · Decide. The questions at the end of [BACKFILL_PLAN.md](docs/plans/BACKFILL_PLAN.md).
2. **Build the backfill** · Claude. Add past trips from memory, from photo folders on the laptop (staged by Claude, posted through a web importer), or from the iPhone photo library. Design and order of work: [BACKFILL_PLAN.md](docs/plans/BACKFILL_PLAN.md).

## Editing trips

1. **Remove a detected stay when the location points behind it are deleted** · Claude. Today the stay still shows where you were.
2. **Edit and delete buttons in the website's owner mode** · Claude. Today they are in the app only.
3. **Change the time or place of an event after posting** · Claude. Edits cover text only.
4. **Delete a whole trip** · Claude. Today a trip can be unpublished, and its events deleted one at a time.

## Video and voice

1. **Attachments over 4 MB** · Claude. The server takes files up to 250 MB (50 MB for photos) through an upload link, but the app still sends every file inline, so the API rejects any over 4 MB, which rules out most videos. Finished when the app sends files over 4 MB through the link and prepares videos as 720p H.264 clips of up to a minute.
2. **Show videos and voice notes on the pages** · Claude. Videos are captured but never shown. Voice notes show their transcript without a player. Videos need attachments over 4 MB first.

## Upkeep

1. **Major upgrades** · Claude. Node 22 on Lambda reaches end of life in April 2027. Plan: [MAJOR_UPGRADES_PLAN.md](docs/plans/MAJOR_UPGRADES_PLAN.md).
2. **A CloudWatch dashboard and request tracing** · Claude. Alarms already email on failures.
3. **Self-hosted Kafka** (`kafkaMode=selfhost`) · Decide. Specified in the PRD; the code throws an error. The Basic cluster costs $1 to $8 a month, so there is little to save.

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

## Done recently

- 2026-12-22 · A batch upload can carry attachments: each item names a file sent ahead through an upload link (`POST /v1/uploads`)
- 2026-12-22 · Every action in the workflows runs on Node 24: `setup-node` v7, `setup-java` v6, `configure-aws-credentials` v6 and `setup-gradle` v5
- 2026-12-22 · Every Lucid diagram page matches its Mermaid file, including the Confluent deploy path, the dependency-check panel and the eight alarms. Each `.mmd` file's first comment names its Lucid document by title and id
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
