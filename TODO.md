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
| Graph database (AuraDB) | New Free instance, rebuilt from S3. It runs in Belgium, about 90 ms per query from AWS. Free instances pause after 3 days without use and are deleted after 30 days paused. |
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
  - Edit a caption and delete a photo on a live trip. The page should follow within a minute, and the photo's address should stop working.
  - Pause and resume a trip.
  - Unpublish and republish a trip from the phone and from the website.

## P1 · Bugs

- [ ] **T-50 · Pages can miss the newest event.** The live-publisher and the graph-writer read the same Kafka topic independently, and the live-publisher often renders first, from a graph without the event. Nothing renders the page again until the next event.
  - After a full replay, every trip page loses most of its events. Until this is fixed, publish each trip again afterwards ([GETTING_STARTED §18.4](docs/GETTING_STARTED.md#184-replace-the-auradb-instance), step 6).
  - On 2026-12-21 a note outside any trip missed the homepage by 0.2 s. `just publish --atlas` adds it.

## Decisions for you

- [ ] **T-13 · Let Claude write to trips through MCP.** Owner-only tools to add notes, link events and import photos, all going through `/v1/produce`. `@bot` would also gain access to the graph.
- [ ] **T-15 · Apple Watch workouts.** The server accepts the `workout` event. The app does not capture it and would need HealthKit permission.
- [ ] **T-16 · Sources for nearby places.** Street trees, Freedom Trail, public art, food trucks, historic districts or open space. The `wandering_os_knowledge_graph` repo already loads New England GIS data.
- [ ] **T-17 · Move this list to Jira**, or keep it here.
- [ ] **T-24 · Backfill choices.** Three questions at the end of [BACKFILL_PLAN.md](docs/BACKFILL_PLAN.md).

## Planned

- [ ] **T-25 · Backfill past places.** Write a post for a remembered place, or start from a trip the app finds in the photo library. Design and order of work: [BACKFILL_PLAN.md](docs/BACKFILL_PLAN.md).
- [ ] **T-26 · Polish the UI.** Direction is open. Candidates:

  | Where | What looks unfinished |
  |---|---|
  | Trip page | The header fills about 40% of a desktop window and half of a phone screen before the map. |
  | Trip page | The first card is an empty "Trip begins". |
  | Trip page | The header says "1692 events" and the card below says "1 / 63". |
  | Trip map | Markers overlap where captures are dense. The bright basemap clashes with the dark page. |
  | Homepage map | Opens on New Hampshire instead of framing the trips. |
  | Homepage | A lone bot reply appears among the stray captures. |
  | iPhone app | Unstyled system lists, and the app is still named "Event Producer". |

## Missing or incomplete features

**Capture (iPhone)**

- [ ] **T-27** Attachments over 4 MB. The API rejects them, which rules out most videos.
- [ ] **T-28** Polygon and decoy privacy zones in the app. Today they need the API.
- [ ] **T-45** Delete a whole trip. Today a trip can be unpublished, and its events deleted one at a time.
- [ ] **T-46** Change the time or place of an event after posting. Edits cover text only.
- [ ] **T-49** Small app issues
  - A pause or trip end rarely carries a place, because it only reuses a fix from the last 60 s. Tracking gets none after 5 minutes of standing still.
  - Location tracking keeps running after a trip ends.
  - Sending a photo or video while offline keeps its capture screen open until the network returns.

**Published pages**

- [ ] **T-30** Videos are captured but never shown. Voice notes show their transcript without a player.
- [ ] **T-31** A "publish while live" switch (PRD §9.3).
- [ ] **T-47** Edit and delete buttons in the website's owner mode. Today they are in the app only.

**Platform**

- [ ] **T-32** Attachments in batch uploads.
- [ ] **T-33** Self-hosted Kafka (`kafkaMode=selfhost`). Specified in the PRD; the code throws an error.
- [ ] **T-34** A CloudWatch dashboard and request tracing.
- [ ] **T-52** Move to the next major versions of TypeScript, the Anthropic SDK, Node, MapLibre and Flink: [MAJOR_UPGRADES_PLAN.md](docs/MAJOR_UPGRADES_PLAN.md).
- [ ] **T-41** Update the Lucid originals of the diagrams to match the Mermaid versions.
- [ ] **T-48** Remove a detected stay when the location points behind it are deleted.

**Proposals and backlog**

- [AUTH_IDP_PLAN.md](docs/AUTH_IDP_PLAN.md): sign-in through an identity provider.
- [CI_OIDC_NATIVE_MIGRATION.md](docs/CI_OIDC_NATIVE_MIGRATION.md): native OIDC resources for CI.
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

Earlier:

- **T-01** Privacy zones use UUID ids
- **T-02** Decoy zones upload and the server masks them
- **T-08** Custom domain
- **T-09** Official West End boundary
- **T-10** MCP keeps notes from private areas, without coordinates
- **T-11** App support for polygon and decoy zones on capture
- **T-12** Coverage gates in CI
