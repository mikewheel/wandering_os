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
| Deploys from GitHub | Fail at AWS sign-in since the repo was renamed. |
| iPhone app | Needs a new install if it was signed with a free Apple ID. |
| Event archive (S3) | Intact: 2,704 events, enough to rebuild the graph. |
| Tests | All pass: services, infra, tools, web, Flink, iOS. |
| AWS cost | About $9 a month while idle. |

The last capture reached the server on 2026-07-11.

## P0 · Restore service

In this order. The check that runs after a backend deploy needs both Kafka and the graph.

- [ ] **T-18 · Let GitHub deploy again.** The deploy role trusts `mikewheel/basic_event_producer_ios`. GitHub now identifies this repo as `mikewheel@22365522/wandering_os@1286418195`.
  - Claude: change `githubRepo` in [config.ts](infra/lib/config.ts) and the synth test.
  - **You:** merge, then run "Bootstrap Downstream CDK Account" in `cloud-account-foundry`. The role cannot deploy its own fix.
- [ ] **T-05 · Create a Basic Kafka cluster** with the Terraform in [infra/confluent/](infra/confluent/README.md). The old one was a Standard cluster on GCP, about $504 a month before usage.
  - **You:** create a Confluent Cloud API key and run `terraform apply`.
- [ ] **T-06 · Create a new AuraDB instance.** **You:** choose Professional (about $66 a month) or Free, which pauses when unused. The graph can be rebuilt from S3 at any time, so Free is enough to start.
- [ ] **T-19 · Connect both and redeploy.**
  1. `just bootstrap-secrets` with the new Kafka and AuraDB values. Press Ctrl-C at the Anthropic prompt, because an empty answer erases the stored key. The [migration runbook](docs/runbooks/confluent-cluster-migration.md) says to stop after Kafka; enter the AuraDB values too.
  2. `terraform output -raw ssm_put_command | bash` in `infra/confluent/` stores the broker address in SSM.
  3. `gh workflow run backend-deploy.yml --ref main`
  4. Check that all six Lambda triggers are enabled.
- [ ] **T-20 · Rebuild the graph.** Follow steps 2 to 5 of [GETTING_STARTED §18.4](docs/GETTING_STARTED.md#184-replace-the-auradb-instance). Step 3 matters: without it, `just replay --reset` loses links between events in an empty database (reproduced in a test container).
- [ ] **T-03 · Reinstall the iPhone app** with `just flash Release`. **You:** connect the phone.
- [ ] **T-04 · Send a test note.** Check that it leaves the Outbox, then tap "Send all" to upload anything captured since the outage. Failed uploads are never resent automatically (T-36).
- [ ] **T-07 · Check the Anthropic key** by sending an `@bot` message. It last worked in July.

## P1 · Bugs

- [ ] **T-35 · Taking a trip down fails partway.** `DELETE /v1/trips/{id}` edits `atlas/data.json`, which its Lambda has no permission to read or write (confirmed with the IAM policy simulator). The request stops before clearing CloudFront, so cached photos stay public and the trip stays on the homepage map. No trip is hidden today. Fix the grant in [api-stack.ts](infra/lib/api-stack.ts).
- [ ] **T-42 · Owner mode on the website does not work.** The API answers the browser's cross-origin check with 404, so inserting a note, re-publishing and unpublishing from a trip page are all blocked. Add CORS for the site's domain in [api-stack.ts](infra/lib/api-stack.ts).
- [ ] **T-21 · A repeated `trip_start` resets the trip.** `applyTripLifecycle` in [ledger.ts](services/api/src/ledger.ts) replaces the whole record. A retried upload makes a hidden trip public again, clears its end time and loses the graph-writer's position. It also marks imported old trips as live.
- [ ] **T-22 · Photos chosen from the library get the wrong date and place.** The app records today's date and the phone's current location instead of the photo's own. See [MediaCaptureView.swift](app/BasicEventProducer/Features/Media/MediaCaptureView.swift).
- [ ] **T-36 · Failed uploads wait for a manual "Send all".** The app should resend when it opens or the network returns.
- [ ] **T-37 · Privacy zones created offline are lost.** The upload is not retried, and the next launch replaces the phone's list with the server's. Locations inside the zone are then recorded again. See [PrivacyZoneStore.swift](app/BasicEventProducer/Features/PrivacyZones/PrivacyZoneStore.swift).
- [ ] **T-38 · `just import-photos` fails on iPhone HEIC photos,** after it has already created the trip. Converting to JPEG first works. Trip names with spaces also need double quoting, because the [justfile](justfile) splits arguments.
- [ ] **T-23 · Outages are silent.** Only the billing alarm sends email. The other CloudWatch alarms notify nobody, and `/v1/health` does not check Kafka or the graph.
- [ ] **T-43 · Flink mishandles old and slow-moving trips.**
  - It drops events more than 5 minutes older than the newest it has seen in any trip, so trips must be replayed oldest first.
  - A replay can merge two visits to one place into a single stay, which adds a duplicate to the graph.
  - The app sends nothing while you sit still, so a real stay can be missed.
- [ ] **T-39 · `just bootstrap-deploy-core` resets the Kafka address** to a placeholder when run again. It should pass the address from SSM, as the other scripts do.
- [ ] **T-40 · Small cleanups**
  - `just replay --reset` should clear the graph-writer's saved positions itself.
  - The GitHub deploy role can read and delete objects in every S3 bucket, including the archive.
  - `@bot` sends no reply once the daily limit is reached.
  - `just bootstrap-secrets` should keep the stored value when an answer is empty.
  - `WosCoreStack` should output the zones table name, which `just publish` needs.
  - The MCP schema's example route query includes stays.
  - Two footers in the app's Settings screen are out of date.
  - The responder loads privacy zones without validating them, unlike the other services.
  - `tools/__pycache__` is tracked in git.
  - The homepage shows a trip that never ended as "live now" forever. The trip page stops after 6 hours.
  - `tools/src/fixtures.ts` overwrites the fixtures README with old text.

## Decisions for you

- [ ] **T-13 · Let Claude write to trips through MCP.** Owner-only tools to add notes, link events and import photos, all going through `/v1/produce`. `@bot` would also gain access to the graph.
- [ ] **T-15 · Apple Watch workouts.** The server accepts the `workout` event. The app does not capture it and would need HealthKit permission.
- [ ] **T-16 · Sources for nearby places.** Street trees, Freedom Trail, public art, food trucks, historic districts or open space. The `wandering_os_knowledge_graph` repo already loads New England GIS data.
- [ ] **T-17 · Move this list to Jira**, or keep it here.
- [ ] **T-24 · Backfill choices.** Three questions at the end of [BACKFILL_PLAN.md](docs/BACKFILL_PLAN.md).

## Planned

- [ ] **T-25 · Backfill past places.** Write a post for a remembered place, or start from a trip the app finds in the photo library. Design and order of work: [BACKFILL_PLAN.md](docs/BACKFILL_PLAN.md). Starts with T-21.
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

- [ ] **T-14** Pause and resume buttons. The server already handles both events.
- [ ] **T-27** Attachments over 4 MB. The API rejects them, which rules out most videos.
- [ ] **T-28** Polygon and decoy privacy zones in the app. Today they need the API.
- [ ] **T-29** Remove or edit an event after posting, and delete a whole trip.

**Published pages**

- [ ] **T-30** Videos are captured but never shown. Voice notes show their transcript without a player.
- [ ] **T-31** A "publish while live" switch (PRD §9.3).

**Platform**

- [ ] **T-32** Attachments in batch uploads.
- [ ] **T-33** Self-hosted Kafka (`kafkaMode=selfhost`). Specified in the PRD; the code throws an error.
- [ ] **T-34** A CloudWatch dashboard and request tracing.
- [ ] **T-41** Update the Lucid originals of the diagrams to match the Mermaid versions.

**Proposals and backlog**

- [AUTH_IDP_PLAN.md](docs/AUTH_IDP_PLAN.md): sign-in through an identity provider.
- [CI_OIDC_NATIVE_MIGRATION.md](docs/CI_OIDC_NATIVE_MIGRATION.md): native OIDC resources for CI.
- PRD §14: comments, inReach tracking, GPX export, offline maps.

## Done

- **T-01** Privacy zones use UUID ids
- **T-02** Decoy zones upload and the server masks them
- **T-08** Custom domain
- **T-09** Official West End boundary
- **T-10** MCP keeps notes from private areas, without coordinates
- **T-11** App support for polygon and decoy zones on capture
- **T-12** Coverage gates in CI
