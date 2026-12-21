# TODO

Project status and open work. Last audit: 2026-12-21.

- **P0** blocks the app from working. **P1** is a bug or privacy fix. **P2** is an improvement.
- **You** marks steps that need your accounts, phone or decision. Claude can do the rest.

## Current state

| Part | State |
|---|---|
| Published site (travel.michaelwheeler.ai) | Works. Three trips from July. |
| API (`/v1/health`) | Works. Reports Kafka, graph and triggers as true. |
| Kafka | New Basic cluster on AWS us-east-1, created with Terraform. |
| Graph database (AuraDB) | New Free instance, rebuilt from S3. It runs in Belgium, about 90 ms per query from AWS. Free instances pause after 3 days without use and are deleted after 30 days paused. While it is paused, live pages wait for it. |
| MCP server, `@bot` | Work. |
| Live pages, edits, pauses | Deployed, not yet tried on a real trip (T-44). |
| Flink | Deployed and stopped. Start it for a trip with `just live-up`. |
| Deploys from GitHub | Work. |
| iPhone app | Reinstalled 2026-12-21. Notes reach the server. |
| Event archive (S3) | Intact. |
| Tests | All pass: services, infra, tools, web, Flink, iOS. |
| Dependencies | Up to date within their version ranges, with no known vulnerabilities. Major upgrades are planned in T-52. |
| AWS cost | About $9 a month while idle, plus $1 to $8 for Kafka. |

## P0 · Restore service

None open.

## Try on the next trip

- [ ] **T-44 · Try the new behavior in production.** **You:** start a short trip.
  - Check that a stay and live statistics appear while Flink runs (`just live-up`, then `just live-down`).
  - Check that a note sent outside a trip appears under "Stray Captures" within a minute.
  - Edit a caption and delete a photo on a live trip. The page should follow within a minute, and the photo's address should stop working.
  - Pause and resume a trip.
  - Unpublish and republish a trip from the phone and from the website.

## P1 · Bugs

- [ ] **T-55 · Pages can lag after the last event of a burst.** The live-publisher skips a rebuild within 45 seconds of the previous one. If no event follows, a trip page waits for the next event, or for `trip_end`. Homepage strays mark the rebuild as pending, but the pending rebuild also waits for the next event of any kind.
  - Likely fix: a schedule that runs the live-publisher every few minutes to finish pending rebuilds, and a pending mark for trips like the one strays have. The schedule needs a row in PRD §16.1.

## Decisions for you

- [ ] **T-13 · Let Claude write to trips through MCP.** Owner-only tools to add notes, link events and import photos, all going through `/v1/produce`. `@bot` would also gain access to the graph.
- [ ] **T-15 · Apple Watch workouts.** The server accepts the `workout` event. The app does not capture it and would need HealthKit permission.
- [ ] **T-24 · Backfill choices.** The questions at the end of [BACKFILL_PLAN.md](docs/plans/BACKFILL_PLAN.md).

## Planned

- [ ] **T-25 · Backfill past places.** Add past trips from memory, from photo folders on the laptop (staged by Claude, posted through a web importer), or from the iPhone photo library. Design and order of work: [BACKFILL_PLAN.md](docs/plans/BACKFILL_PLAN.md).
- [ ] **T-26 · Polish the UI.** Candidates and where the code is: [UI_POLISH.md](docs/plans/UI_POLISH.md).

## Missing or incomplete features

In priority order within each group.

**Next**

- [ ] **T-49 · Small app issues.** First because they affect every trip.
  - Location tracking keeps running after a trip ends, which drains the battery and records where you go afterwards.
  - A pause or trip end rarely carries a place, because it only reuses a fix from the last 60 s. Tracking gets none after 5 minutes of standing still.
  - Sending a photo or video while offline keeps its capture screen open until the network returns.
- [ ] **T-48 · Remove a detected stay when the location points behind it are deleted.** Today the stay still shows where you were.
- [ ] **T-27 · Attachments over 4 MB.** The API rejects them, which rules out most videos.
- [ ] **T-30 · Show videos and voice notes on the pages.** Videos are captured but never shown. Voice notes show their transcript without a player. Videos need T-27 first.
- [ ] **T-52 · Major upgrades.** Node 22 on Lambda reaches end of life in April 2027. Plan: [MAJOR_UPGRADES_PLAN.md](docs/plans/MAJOR_UPGRADES_PLAN.md).

**Later**

- [ ] **T-47 · Edit and delete buttons in the website's owner mode.** Today they are in the app only.
- [ ] **T-46 · Change the time or place of an event after posting.** Edits cover text only.
- [ ] **T-45 · Delete a whole trip.** Today a trip can be unpublished, and its events deleted one at a time.
- [ ] **T-28 · Polygon and decoy privacy zones in the app.** The API and the `manage-privacy-zones` skill handle them today.
- [ ] **T-34 · A CloudWatch dashboard and request tracing.** Alarms already email on failures.
- [ ] **T-31 · A "publish while live" switch** (PRD §9.3).

**Backlog**

- [ ] **T-32 · Attachments in batch uploads.** The app sends attachments one at a time, which works.
- [ ] **T-33 · Self-hosted Kafka** (`kafkaMode=selfhost`). Specified in the PRD; the code throws an error. The Basic cluster costs $1 to $8 a month, so there is little to save.
- [ ] **T-41 · Update the Lucid originals of the diagrams** to match the Mermaid versions.
- Plans without a schedule: [identity-provider sign-in](docs/plans/AUTH_IDP_PLAN.md), [native OIDC resources for CI](docs/plans/CI_OIDC_NATIVE_MIGRATION.md), [other model providers for the app](docs/plans/APPLE_FOUNDATION_MODELS_PROVIDERS.md).
- PRD §14: comments, inReach tracking, GPX export, offline maps.

## Done

Restored and deployed in December 2026:

- **T-03** iPhone app reinstalled
- **T-04** A test note reached the server and the homepage
- **T-05** New Kafka cluster, managed by Terraform
- **T-06** New AuraDB instance
- **T-07** The Anthropic key works: `@bot` answered the replayed notes
- **T-14** Pause and resume a trip
- **T-18** GitHub can deploy again
- **T-19** Kafka and the graph connected, everything redeployed
- **T-20** Graph rebuilt from S3
- **T-21** A repeated `trip_start` no longer resets the trip
- **T-22** Photos from the library keep their own date and place
- **T-23** Kafka, the graph and the triggers are checked every 30 minutes, and every alarm sends email
- **T-29** Edit the text of an event, or delete it, after posting
- **T-35** Taking a trip down finishes and clears the photo cache
- **T-36** The app resends unsent events by itself
- **T-37** Privacy zones changed offline are kept and sent later
- **T-38** `just import-photos` reads HEIC and checks every photo before uploading
- **T-39** `just bootstrap-deploy-core` keeps the Kafka address
- **T-40** Small cleanups: replay, deploy permissions, bot limit, secrets, zone validation, "live now" trips
- **T-42** Owner mode on the website can call the API
- **T-43** Flink handles old trips in any order and finds stays while the phone is silent. A stay at the edge of a privacy zone stays private
- **T-51** The graph refuses duplicate events when graph-writer runs overlap
- **T-53** `just flash` finds the phone with Xcode 27
- **T-54** Packages updated, including sharp 0.35 for its security fixes
- **T-50** The live-publisher reads `wos.graphed.v1`, which the graph-writer fills after each write, so pages and the homepage no longer miss the newest event, and a replay needs no republish

Earlier:

- **T-01** Privacy zones use UUID ids
- **T-02** Decoy zones upload and the server masks them
- **T-08** Custom domain
- **T-09** Official West End boundary
- **T-10** MCP keeps notes from private areas, without coordinates
- **T-11** App support for polygon and decoy zones on capture
- **T-12** Coverage gates in CI
