# Reading the tests: a guided tour

This document explains how to read the Wandering OS test suites to understand
the system itself. The tests are the most precise statement of what the
platform promises: which payloads must parse forever, what happens when the
same message arrives twice, which coordinates may never leave the graph, and
what a deploy is not allowed to cost. If you read the suites in the order
below, you will have walked the whole pipeline — from the iOS app's wire
format to the CloudFormation stacks — without reading a line of production
code first.

## How the tests fit together

The monorepo holds 85 test files across the TypeScript services, the shared
event-contract library, the CDK infrastructure package, the CLI tools, the
React web viewer, the Flink stream job (Java), and the iOS app (Swift).
Everything is test-driven for `services/`, `flink/`, and `web/src/lib`: the
failing test is written before the code. Four CI workflows enforce the suites
on every pull request, and coverage thresholds declared in each workspace are
merge-blocking (details in [Coverage gates](#coverage-gates-and-what-blocks-merge)).

![Test map](diagrams/test-map.svg)

Diagram index, sources, and editable Lucid versions: [docs/diagrams](diagrams/README.md)

To run the same test command CI's backend job runs, from the repo root:

```sh
npm test --workspaces --if-present -- --coverage
```

The Flink job (`./gradlew -p flink test`) and the iOS app (Xcode) have their
own runners and are covered at their tour stops. Suites that need Docker or
the `exiftool` binary detect the dependency and skip themselves when it is
missing, so the command above always completes on a bare laptop; the skipped
suites still run in CI (with one exception — see
[Known issues](#known-issues)).

Two test patterns recur everywhere and are worth naming before the tour:

- **Golden fixtures** — real payloads captured from the shipped v0.1.0 iOS
  app, committed to the repo, that every parsing layer must accept forever.
- **Duplicate-delivery tests** — Kafka (the message bus between ingest and
  all consumers) delivers each message *at least* once, so every consumer
  must prove that a second delivery of the same message is harmless, and must
  do so before its handler logic exists.

## The tour

### Stop 1 — Golden fixtures: the v0.1.0 compatibility promise

**Question answered: can the app that already shipped keep talking to us forever?**

The phone in the field runs app version 0.1.0 and cannot be forced to update,
so the payloads it sends — not any spec document — define the wire format.
Four of those payloads (a note, a location, a location stream, a photo) are
committed as JSON in [services/shared/fixtures](../services/shared/fixtures),
and three independent layers parse the identical files:
[services/shared/test/envelope.test.ts](../services/shared/test/envelope.test.ts)
(the shared normalizer),
[services/api/test/produce.test.ts](../services/api/test/produce.test.ts)
(the ingest HTTP endpoint, as real multipart uploads), and
[flink/src/test/java/dev/wanderingos/flink/EnvelopeSerdeGoldenTest.java](../flink/src/test/java/dev/wanderingos/flink/EnvelopeSerdeGoldenTest.java)
(the stream job, in Java). Because all three read the same files, no layer
can drift from the others without a red build.

- Run: `npm test --workspace services/shared` (and `services/api`,
  `./gradlew -p flink test` for the other two layers)
- Needs: nothing

### Stop 2 — Envelope and normalization tests: one canonical event shape

**Question answered: how does a legacy payload become the event every consumer sees?**

[services/shared/test/envelope.test.ts](../services/shared/test/envelope.test.ts)
pins the normalization rules: legacy type names (`locationStream`,
`sensorSnapshot`, `llm`, `video`) map to canonical ones, the client's UUID is
preserved (lowercased) as the idempotency key, synthesized event ids are
stable across runs, and events bucket into Day nodes in trip-local time.
[services/shared/test/schema.test.ts](../services/shared/test/schema.test.ts)
covers both zod schemas — zod is the TypeScript runtime-validation library;
these schemas in `services/shared` are the single event contract that every
service imports rather than redefining. A 100 percent branch-coverage gate on
[services/shared/src/envelope.ts](../services/shared/src/envelope.ts) means
no normalization branch can ship untested.

- Run: `npm test --workspace services/shared`
- Needs: nothing (the one integration file,
  [kafka.int.test.ts](../services/shared/test/kafka.int.test.ts), spins up a
  Kafka-compatible Redpanda broker in Docker and skips itself when Docker is
  down)

### Stop 3 — Duplicate-delivery tests: the idempotency convention

**Question answered: what happens when Kafka delivers the same event twice?**

Every consumer package opens with a duplicate-delivery test, and each one
documents that consumer's specific idempotency strategy:

| Consumer | Test | Strategy proven |
|---|---|---|
| archiver | [services/archiver/test/handler.test.ts](../services/archiver/test/handler.test.ts) | second delivery is a clean S3 overwrite of the same key |
| graph-writer | [services/graph-writer/test/handler.test.ts](../services/graph-writer/test/handler.test.ts) | second delivery is a no-op (graph MERGE) |
| live-publisher | [services/live-publisher/test/duplicate.test.ts](../services/live-publisher/test/duplicate.test.ts) | duplicated batch regenerates byte-identical output |
| responder | [services/responder/test/handler.test.ts](../services/responder/test/handler.test.ts) | duplicate job yields the same reply envelope (identical except `createdAt`), deduplicated at produce by event id |
| api (producer side) | [services/api/test/produce.test.ts](../services/api/test/produce.test.ts) | a repeated POST returns 202 `{duplicate:true}` with zero Kafka records |

The same suites also prove the failure path: a poison (unparseable) record
throws, so the Lambda event source retries it and finally diverts it to the
dead-letter queue — the SQS queue `wos-events-dlt`, which stands in for the
PRD's `wos.events.dlt` topic — instead of silently dropping it.

- Run: `npm test --workspace services/<name>`
- Needs: nothing (these are the unit files, not the integration files)

### Stop 4 — The graph-writer splice suite: out-of-order arrivals

**Question answered: does the trip timeline stay correct when events arrive late?**

The device's `createdAt` timestamp is authoritative for ordering, but the
network delivers events in whatever order it likes. The graph-writer keeps two
ordered chains in the graph — NEXT (all events) and TRACK (location fixes) —
and must splice a late arrival into the middle of both.
[services/graph-writer/test/writer.int.test.ts](../services/graph-writer/test/writer.int.test.ts)
exercises the fast path and the splice path against a real Cypher engine, and
[services/graph-writer/test/splice.property.int.test.ts](../services/graph-writer/test/splice.property.int.test.ts)
proves the property form of the guarantee: N events inserted in random order
produce chains identical to inserting them sorted.
[labels.test.ts](../services/graph-writer/test/labels.test.ts) pins the node
label and property taxonomy per event type. The testcontainer harness in
[services/graph-writer/test/harness.ts](../services/graph-writer/test/harness.ts)
is shared: the MCP and publisher integration suites import it so their graphs
are seeded by the real production writer, not a hand-built approximation.

- Run: `npm test --workspace services/graph-writer`
- Needs: Docker (starts a Neo4j 5 container), or set `WOS_GRAPH_URI` /
  `WOS_GRAPH_USER` / `WOS_GRAPH_PASSWORD` to use an external Neo4j instance
  (trip ids are prefixed `test-` and torn down). Skips itself if neither is
  available. First run pulls the image; hook timeouts allow up to 8 minutes.

### Stop 5 — API route tests: the ingest surface

**Question answered: what does the HTTP API accept, reject, and say when it rejects?**

[services/api/test/produce.test.ts](../services/api/test/produce.test.ts) is
the largest single statement of ingest behavior: the golden multipart
fixtures upload successfully, photo binaries land in S3, batch mode works,
authentication is owner-only, and 4xx responses carry wording a person on a
trail can act on.
[consume.test.ts](../services/api/test/consume.test.ts) covers the read-back
endpoint, and [zones.test.ts](../services/api/test/zones.test.ts) covers the
privacy-zone routes, including a version guard that prevents two clients from
silently overwriting each other's zone lists.

- Run: `npm test --workspace services/api`
- Needs: nothing (AWS clients are mocked)

### Stop 6 — Publisher EXIF proof: no coordinates in published photos

**Question answered: can a published photo leak GPS or device metadata?**

Photos carry EXIF metadata — camera-embedded tags that can include GPS
coordinates and device identifiers.
[services/publisher/test/assets.exif.test.ts](../services/publisher/test/assets.exif.test.ts)
first *injects* GPS and device EXIF into a generated JPEG, runs the publish
pipeline, then shells out to the `exiftool` binary to assert the output has
none. Injecting first matters: a clean source image would make the assertion
pass vacuously. Around it,
[scrub.test.ts](../services/publisher/test/scrub.test.ts) proves privacy
zones apply to routes, stays, and events on the publish path, and
[schema.test.ts](../services/publisher/test/schema.test.ts) plus
[golden.int.test.ts](../services/publisher/test/golden.int.test.ts) validate
the published `data.json`/`live.json` against the same schema the web
viewer's committed fixtures use, so publisher and viewer cannot drift. The
publish flow is integration-tested end to end; it has not yet been exercised
in production, because no real trip has been published.

- Run: `npm test --workspace services/publisher`
- Needs: `exiftool` on PATH for the EXIF file (`brew install exiftool`;
  skips itself otherwise) and Docker for `golden.int.test.ts` (same graph
  harness and skip rules as stop 4)

### Stop 7 — MCP scrub tests: the friend-facing privacy boundary

**Question answered: can a friend's AI assistant extract private coordinates?**

The MCP server (MCP is the Model Context Protocol, the standard that lets AI
assistants call tools over HTTP) is the surface friends query, so it carries
the strictest privacy tests.
[services/mcp/test/scrub.test.ts](../services/mcp/test/scrub.test.ts) covers
the device-metadata key denylist, zone-coordinate detection — including
defenses against renaming a coordinate column with an alias to sneak it past
the filter — mask-to-point and drop zone behavior, and gap semantics for
line strings. A 100 percent branch gate on
[services/mcp/src/scrub.ts](../services/mcp/src/scrub.ts) backs it.
[cypher-guard.test.ts](../services/mcp/test/cypher-guard.test.ts) proves the
query tool is read-only (write-clause denylist, forced result LIMIT, timeout),
and [handler.test.ts](../services/mcp/test/handler.test.ts) covers
authentication, rate limiting, and the public access tier. The two
integration files (`tools.int.test.ts`,
[journey-july4.int.test.ts](../services/mcp/test/journey-july4.int.test.ts))
query a graph seeded through the real graph-writer.

- Run: `npm test --workspace services/mcp`
- Needs: nothing for the unit files; Docker or `WOS_GRAPH_URI` for the two
  integration files (same rules as stop 4)

### Stop 8 — Responder tests: the bot, with a mocked model

**Question answered: what does the reply bot guarantee without ever calling the real API?**

The responder consumes bot-job messages and replies using Anthropic's Claude
API — but no test makes a real API call.
[services/responder/test/provider.test.ts](../services/responder/test/provider.test.ts)
mocks the Anthropic client, and the suites around it pin the behavior that
matters regardless of what the model says:
[respond.test.ts](../services/responder/test/respond.test.ts) proves in-zone
coordinates never reach the model prompt and that loop and reply-cap guards
hold, [gaps.test.ts](../services/responder/test/gaps.test.ts) covers the
interview gap-finder (paused spans count as intentional silence),
[cap.test.ts](../services/responder/test/cap.test.ts) covers the atomic
30-replies-per-day counter, and
[emit.test.ts](../services/responder/test/emit.test.ts) proves replies enter
the event pipeline only through the produce path, as ordinary events (the bot
also writes a companion row to the owner's inbox table — see
[Known issues](#known-issues)). The responder is integration-tested; its
Lambda has not yet run in production.

- Run: `npm test --workspace services/responder`
- Needs: nothing

### Stop 9 — Web tests: vitest units and Playwright end-to-end

**Question answered: does the trip viewer stay consistent while a user scrubs, follows live, and deep-links?**

The viewer's core hazard is drift between linked views (map, timeline,
media). [web/src/lib/brushLink.test.ts](../web/src/lib/brushLink.test.ts)
attacks it with randomness: 100+ random actions against the reducer, zero
drift allowed;
[web/src/hooks/useBrushLink.test.tsx](../web/src/hooks/useBrushLink.test.tsx)
repeats the invariant at the React-hook level with all five `activeIndex`
writers and 120 random interactions. The rest of the unit files cover live
feed growth, owner-mode inserts, the staleness banner, config parsing,
event-type colors, and the footer prompts.
[web/e2e/viewer.spec.ts](../web/e2e/viewer.spec.ts) then drives a real
Chromium browser with Playwright (a browser-automation test framework)
against a production build served by `vite preview`, using the committed
trip fixtures in [web/public/fixtures](../web/public/fixtures) — no backend
involved. It covers live follow, scrub-back detach and "Jump to live"
reattach, deep-link restore via `#e=<eventId>`, and owner-mode token unlock.
One quirk worth knowing: Playwright launches Chromium with
`--enable-unsafe-swiftshader` because the map library needs WebGL, which
headless Chromium otherwise lacks.

- Run: `npm test --workspace web` (units);
  `npm run test:e2e --workspace web` (end-to-end; first time run
  `cd web && npx playwright install --with-deps chromium`)
- Needs: nothing beyond the one-time Playwright browser download

### Stop 10 — Flink MiniCluster tests: event time under late arrival

**Question answered: does the stream job stay correct when location batches arrive a minute late?**

The iOS app uploads location fixes in batches up to 60 seconds after the
fact — by design — so the Flink job's core obligation is event-time
correctness under late arrival. The tests run on Flink's MiniCluster, an
in-process mini deployment of the stream engine, so no Docker is needed.
[StayPointDetectorTest.java](../flink/src/test/java/dev/wanderingos/flink/StayPointDetectorTest.java)
proves a deliberately late batch neither splits nor duplicates a detected
stay and that replay regenerates identical stay ids;
[LiveStatsTest.java](../flink/src/test/java/dev/wanderingos/flink/LiveStatsTest.java)
proves a late fix within the watermark bound lands in its event-time window.
[EnvelopeSerdeGoldenTest.java](../flink/src/test/java/dev/wanderingos/flink/EnvelopeSerdeGoldenTest.java)
re-parses the stop-1 golden fixtures in Java and proves malformed messages
are skipped, never crash the job.

- Run: `./gradlew -p flink test`
- Needs: Java 17; no Docker

### Stop 11 — Infrastructure synth tests: FinOps and secret handling as assertions

**Question answered: can a code change quietly make the system expensive or leak a secret into a template?**

CDK (the AWS Cloud Development Kit) turns TypeScript into CloudFormation
templates; "synth" generates those templates without deploying anything.
[infra/test/synth.test.ts](../infra/test/synth.test.ts) synthesizes all ten
stacks and asserts the cost and safety invariants directly on the output: no
NAT gateways, no MSK (both standing-cost items this project bans), the
60-dollar budget and cost-anomaly monitor exist, every stack carries the
project/stack/env tags, and — the secret-handling invariant — no Lambda
environment variable embeds a secret value in any template; the Lambdas carry
secret ARNs and resolve them at runtime. (The one deliberate deploy-time
embed, the CloudFront origin-verify header, is documented in
[docs/SECURITY_IAM.md](SECURITY_IAM.md).)
[infra/test/bundling.test.ts](../infra/test/bundling.test.ts) pins the sharp
image library's native binary to linux/x64, so deploying from a Mac cannot
ship Darwin binaries into a Lambda.

- Run: `npm test --workspace infra`
- Needs: nothing

### Stop 12 — App XCTests: the capture side of the contract

**Question answered: does the app build exactly the envelope the backend's golden fixtures expect?**

Six XCTest files (Apple's unit-test framework) cover the pure logic extracted
from the SwiftUI app.
[EnvelopeBuilderTests.swift](../app/BasicEventProducerTests/EnvelopeBuilderTests.swift)
is the mirror image of stop 1: it pins the exact JSON the app sends —
canonical type names, lowercased event ids, batch encoding.
[BatchPolicyTests.swift](../app/BasicEventProducerTests/BatchPolicyTests.swift)
pins the location-batch flush policy (60 seconds, 20 fixes, or
flush-on-capture);
[ZoneFilterTests.swift](../app/BasicEventProducerTests/ZoneFilterTests.swift)
and
[PolygonZoneTests.swift](../app/BasicEventProducerTests/PolygonZoneTests.swift)
prove drop-zone fixes are filtered on-device before anything is sent, while
mask-zone fixes deliberately upload so the server can relocate them (drop wins
over mask on overlap); and
[TripManagerTests.swift](../app/BasicEventProducerTests/TripManagerTests.swift)
covers the trip lifecycle.

- Run:
  `xcodebuild -project app/BasicEventProducer.xcodeproj -scheme BasicEventProducer -destination "platform=iOS Simulator,id=<simulator-id>" CODE_SIGNING_ALLOWED=NO test`
- Needs: Xcode with the iOS 26 SDK and a simulator

## Coverage gates and what blocks merge

The gates come from [PRD section 15](PRD.md): at least 80 percent line
coverage for every `services/*` package, plus 100 percent *branch* coverage
on the pure-logic modules where a missed branch is a silent, costly bug. The
thresholds live in each workspace's `vitest.config.ts`, not in CI. As
implemented, the 100-percent-branch files are
[services/shared/src/envelope.ts](../services/shared/src/envelope.ts)
(back-compat synthesis),
[services/mcp/src/scrub.ts](../services/mcp/src/scrub.ts) and
[services/publisher/src/scrub.ts](../services/publisher/src/scrub.ts)
(privacy scrubs), and
[services/graph-writer/src/labels.ts](../services/graph-writer/src/labels.ts).
Two notes for anyone comparing this to the PRD's wording: the PRD names
`splice.ts`, a file that does not exist — the splice logic lives in
[services/graph-writer/src/writer.ts](../services/graph-writer/src/writer.ts)
and is guarded by the property suite (stop 4) rather than a branch gate — and
the PRD also lists two Swift files, but no Swift coverage is measured
anywhere. `infra`, `tools`, and `web` declare no thresholds.

CI enforcement is one flag:
[.github/workflows/backend.yml](../.github/workflows/backend.yml) runs
`npm test --workspaces --if-present -- --coverage`, and the `--coverage` flag
is what makes each workspace's declared thresholds fail the build. Declaring
thresholds without that flag checks nothing — this project learned that the
hard way, and the comment above the line in `backend.yml` records it.

What blocks a merge, per workflow:

| Workflow | Trigger paths | Blocking checks |
|---|---|---|
| [backend.yml](../.github/workflows/backend.yml) | `services/**`, `infra/**`, `tools/**`, `package.json` | typecheck, all workspace tests with coverage thresholds, `cdk synth --quiet` |
| [web.yml](../.github/workflows/web.yml) | `web/**` | unit tests (`test` job) and Playwright (`e2e` job); deploy needs both green |
| [flink.yml](../.github/workflows/flink.yml) | `flink/**` | `./gradlew test` (JUnit 5, Java 17) before the JAR is built |
| [app.yml](../.github/workflows/app.yml) | `app/**` | simulator build, then `xcodebuild test`; no coverage measured |

After a merge to main deploys, one final check runs against real AWS: the
smoke script ([tools/src/smoke.ts](../tools/src/smoke.ts)) POSTs a fixture
event to the live ingest API, polls the DynamoDB ledger until the
graph-writer stamps `graphedAt`, optionally asserts the event is visible
through MCP, and cleans up. It is the only test in the repo that touches a
deployed environment.

## Known issues

- **The EXIF-strip gate silently skips in CI.** No workflow installs
  `exiftool`, so
  [services/publisher/test/assets.exif.test.ts](../services/publisher/test/assets.exif.test.ts)
  self-skips on CI runners even though PRD section 15 promises the check runs
  there, and the comment in the test file claims CI installs the package. The
  proof currently runs only on developer machines that have `exiftool`
  installed. The fix is one line in the backend workflow:
  `sudo apt-get install -y libimage-exiftool-perl`.
- **The tools EXIF test hardcodes a Homebrew path.**
  [tools/test/import-photos.exif.test.ts](../tools/test/import-photos.exif.test.ts)
  looks for exiftool only at `/opt/homebrew/bin/exiftool`, so it can never
  run on Linux CI or on Macs with a different Homebrew prefix. The publisher's
  sibling test resolves the binary via `which`; this one should do the same.
- **A redelivered bot job duplicates the phone's inbox card.** The responder's
  duplicate-delivery test proves the reply *event* is deduplicated (same event
  id; produce answers `duplicate: true`), but
  [services/responder/src/emit.ts](../services/responder/src/emit.ts) writes
  the companion inbox row under a freshly generated sort key each time, so a
  second delivery of the same job shows the same reply twice in the app's
  Inbox. The "duplicates are harmless" guarantee holds for the event pipeline,
  not for the inbox. Deriving the sort key from the reply's event id would
  make the write idempotent.

## Where to look next

- [PRD section 15](PRD.md) — the testing strategy the suites implement, layer
  by layer.
- [services/shared/fixtures](../services/shared/fixtures) — the golden
  fixtures themselves; four small JSON files that anchor the whole
  compatibility story.
- [docs/GETTING_STARTED.md](GETTING_STARTED.md) — deploying the system the
  tests protect.
