# TODO

Project status and open work. Last audit: 2026-12-19.

- **P0** blocks the app from working. **P1** is a bug or privacy fix. **P2** is an improvement.
- **You** marks steps that need your accounts, phone or decision. Claude can do the rest.

## Current state

| Part | State |
|---|---|
| Published site (travel.michaelwheeler.ai) | Works. Three trips from July. |
| API (`/v1/health`) | Responds, but new captures go no further. |
| Kafka | Cluster deleted. All six Lambda triggers disabled since 2026-08-02. |
| Graph database (AuraDB) | Instance no longer exists: its hostname does not resolve. |
| MCP server, `@bot`, live pages | Down. They need Kafka, the graph, or both. |
| Deploys from GitHub | Fail at AWS sign-in since the repo was renamed. Fixed in the code (T-18). |
| iPhone app | Needs a new install if it was signed with a free Apple ID. |
| Event archive (S3) | Intact: 2,704 events, enough to rebuild the graph. |
| Tests | All pass: services, infra, tools, web, Flink, iOS. |
| AWS cost | About $9 a month while idle. |

The last capture reached the server on 2026-07-11.

## P0 · Restore service

In this order. The check that runs after a backend deploy needs both Kafka and the graph.

- [ ] **T-18 · Let GitHub deploy again.** The fix to the deploy role is in the code. The role cannot deploy its own fix.
  - **You:** merge, then run "Bootstrap Downstream CDK Account" in `cloud-account-foundry`.
- [ ] **T-05 · Create a Basic Kafka cluster** with the Terraform in [infra/confluent/](infra/confluent/README.md). About $1 to $8 a month. The old one was a Standard cluster on GCP, about $504 a month before usage.
  - **You:** create a Confluent **Cloud** API key. Claude can run `terraform apply` with it.
- [ ] **T-06 · Create a new AuraDB instance.** **You:** choose Free, which pauses when unused, or Professional (about $66 a month). The graph can be rebuilt from S3 at any time, so Free is enough to start.
- [ ] **T-19 · Connect both and redeploy.**
  1. `just bootstrap-secrets` with the new Kafka and AuraDB values. Press Return at the Anthropic prompt to keep the stored key.
  2. `terraform output -raw ssm_put_command | bash` in `infra/confluent/` stores the broker address in SSM.
  3. Dispatch `backend-deploy.yml`, `flink-deploy.yml` and `web-deploy.yml`.
  4. Delete the six Flink snapshots from July ([GETTING_STARTED §18.3](docs/GETTING_STARTED.md#183-replace-the-kafka-cluster), step 5). They hold read positions of the deleted cluster.
  5. Check that `/v1/health` reports `kafka`, `graph` and `triggers` as true.
- [ ] **T-20 · Rebuild the graph.** Follow steps 2 to 5 of [GETTING_STARTED §18.4](docs/GETTING_STARTED.md#184-replace-the-auradb-instance).
- [ ] **T-03 · Reinstall the iPhone app** with `just flash Release`, after the backend deploy: the old API rejects edits and deletes. **You:** connect the phone.
- [ ] **T-04 · Send a test note.** Check that it leaves the Outbox. Anything captured since the outage uploads by itself.
- [ ] **T-07 · Check the Anthropic key** by sending an `@bot` message. It last worked in July.
- [ ] **T-44 · Try the new behavior in production.** Tests cover it, and none of it has run on AWS yet.
  - Edit a caption and delete a photo on a live trip. The page should follow within a minute, and the photo's address should stop working.
  - Pause and resume a trip.
  - Unpublish and republish a trip from the phone and from the website.

## P1 · Bugs

None open. The fixes in the [Done](#done) list reach production with T-19 and T-03.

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
- [ ] **T-41** Update the Lucid originals of the diagrams to match the Mermaid versions.
- [ ] **T-48** Remove a detected stay when the location points behind it are deleted.

**Proposals and backlog**

- [AUTH_IDP_PLAN.md](docs/AUTH_IDP_PLAN.md): sign-in through an identity provider.
- [CI_OIDC_NATIVE_MIGRATION.md](docs/CI_OIDC_NATIVE_MIGRATION.md): native OIDC resources for CI.
- PRD §14: comments, inReach tracking, GPX export, offline maps.

## Done

Waiting for a deploy:

- **T-14** Pause and resume a trip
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

Earlier:

- **T-01** Privacy zones use UUID ids
- **T-02** Decoy zones upload and the server masks them
- **T-08** Custom domain
- **T-09** Official West End boundary
- **T-10** MCP keeps notes from private areas, without coordinates
- **T-11** App support for polygon and decoy zones on capture
- **T-12** Coverage gates in CI
