# July 4th end-to-end journey — test report & seam catalog

**Branch:** `claude/july-4th-e2e-test-c5b31y` · **Date:** 2026-07-04

The July 4th route (Logan → last Blue Line to the West End → dawn walk down
Atlantic Ave → bus to Woods Hole → harbor photo loop → Pie In The Sky → Shining
Sea bike path → Goodwill Park swim → library book fair → West Falmouth →
Falmouth Heights fireworks → Grumpy's → a friend's couch) is now a runnable
end-to-end test: **`services/mcp/test/journey-july4.int.test.ts`** — 78 events
(77 canonical + one legacy v0.1.0 payload) through the real `/v1/produce`
handler (multipart parsing, idempotency, legacy synthesis), the captured bus
envelopes through the real graph-writer against Neo4j, then assertions through
the MCP tools and the publisher.

To make the route testable at all, one new feature had to exist first and was
built TDD (failing tests → implementation, all four exit layers):

## New feature: polygon geofence zones + mask-to-point

- `services/shared/src/zones.ts` — a zone may now carry a `polygon` ring
  ([lon, lat] GeoJSON order) that refines the still-required bounding circle,
  and a `maskTo` point. `zoneVerdict()` is the single decision function:
  `clear` / `drop` (no `maskTo` — the gap stays the feature) / `mask`
  (relocate to the decoy). Overlaps resolve strictest-first (drop wins). A
  zone's own mask target is exempt from scrubbing — North Station sits inside
  the West End ring by design and must never be re-scrubbed into oblivion.
- Enforcement updated at every exit: publisher route/stays/events
  (`publisher/src/scrub.ts`, masked runs collapse to one route point), MCP
  rows/LineStrings (`mcp/src/scrub.ts` — key-named coords rewrite; aliased
  anonymous pairs still drop, erring private), live.json (inherits the
  publisher core), and the responder prompt (`responder/src/respond.ts` — the
  model sees the decoy, never the real block).
- `services/shared/fixtures/zone-west-end.json` — the West End ring
  (hand-traced approximation; see "Boston GIS" below for why) with
  `maskTo: North Station commuter rail platform` and provenance pointing at
  the authoritative BPDA endpoint to swap in later.
- Back-compat: the bounding circle stays required, so the shipped app
  degrades to over-dropping inside the circle (privacy-safe, story-lossy).

## What the journey run proved (all green)

- The wire: 80 multipart POSTs incl. one **legacy v0.1.0 `llm` payload**
  (mapped to `llm_exchange`, stamped with the ledger's active trip), a
  duplicate diner-photo POST (`duplicate: true`, no second Kafka record), a
  batch upload, and a 4.5 MB fireworks original that correctly died with the
  actionable **413**.
- The graph: full NEXT spine, the late-uploaded Bourne Bridge photo and bus
  note **spliced** between their capture-time neighbors on both spines with
  recomputed TRACK meters and re-anchored AT; three local `Day` nodes despite
  UTC rolling over mid-evening; exactly one bot job (the `@bot` Pie In The
  Sky photo); device metadata provably absent from every node.
- The exits: the overnight in the West End reads as **a single North Station
  point** on the MCP route, the published route, `get_timeline`, `where_at`,
  and `query_graph`; West Falmouth is a clean gap everywhere; the §7.4 sweep
  (`battery`, `idfv`, zone-interior coordinates) found nothing.

## Seams found (ranked)

> **Status update (2026-07-05, PR "live-publisher sharp + seams"):**
> **S1 ✅ fixed** (server version guard + UUID fixture id + per-zone-tolerant
> client decode + `{zones}` push body — the app's bare-array PUT had never
> matched `zoneListSchema` at all) · **S2 ✅ fixed** (client polygon +
> maskTo-zones-upload rule) · **S3 deferred** (design stands) ·
> **S4 deferred** (enhancement scaffolding below) · **S5 ✅ decided+fixed**
> (MCP keeps drop-zone rows, coords null — matches the publisher; `where_at`
> still answers with the nearest *visible* fix) · **S6 ✅ fixed**
> (`trip_pause`/`trip_resume` markers; gap-finder skips paused spans) ·
> **S7 ✅ decided** (llm_exchange stays unpublished — documented at the
> whitelist) · **S8 deferred** (design below) · **S9 ✅ fixed** (`workout`
> type, `:Geo` when coords present; health metrics never surface) ·
> **S10 open** (batch attachments — known limitation) · **S11 ✅ fixed**
> (CI runs `--coverage`; shared's graph client is tested against a real
> Neo4j + a mocked Neptune). Also fixed along the way, same PR: sharp
> Lambda bundles are deploy-host independent (the live-publisher DLT
> spiral), and the CI broker-resolve fails loudly instead of silently
> reverting the bus to the signup placeholder.

### S1 — The shipped app will reject the new zone list, then clobber it (data loss)
`PrivacyZone.swift` decodes `id` as `UUID`. Any zone with a non-UUID id makes
`parseZoneList` return nil for the WHOLE list; `pull()` silently keeps the
stale local copy with `lastSyncError` still nil (it *looks* synced). Worse:
the next local edit `push()`es the stale full list and **overwrites the
server's polygon zones** — PUT is full-list with no merge or version check.
Fixes: mint UUID ids for real zones (the journey test documents this); make
`parseZoneList` decode per-zone (skip unknown, keep known); add an
If-Match/version guard to `PUT /v1/privacy-zones`.

### S2 — Client capture-drop defeats mask-to-point for live capture
Layer (a) drops in-zone fixes on the phone, so nothing ever reaches the
server to be masked: with the shipped app, "all events mask to North Station"
is impossible for live West End capture (the bounding circle eats them).
The app needs: polygon support in `ZoneFilter`, and a rule that `maskTo`
zones do **not** capture-drop (upload; the server masks at every exit). Old
clients stay safe (over-drop). Swift changes are deliberately not in this PR
— they can't be compiled/tested from this Linux session.

### S3 — Your "notes to the LLM" get no reply on your own phone
The in-app LLM is Apple FoundationModels, hardware-gated to A17 Pro+; on the
iPhone 12 Pro every `llm_exchange` records a prompt with
`unavailableReason: deviceNotEligible` and no response (the hardware appendix
in `app/README.md` is honest about this). The only Claude on the route is
the `@bot` responder.
If "notes to the LLM along the way" should ever answer back, route them
through the responder (it's an event-triggered Lambda already) rather than
waiting for a phone upgrade.

### S4 — The responder (Claude) has NO connection to the KG MCP server — your context gap, confirmed
`services/responder/src/provider.ts` calls the plain Anthropic SDK
(`claude-sonnet-5`, `max_tokens: 600`) with **no `tools` parameter at all**.
It reads the graph directly (read-only Cypher in `trip.ts`) for its 20-event
context window, and its only write path is emitting a `bot_reply` through
`/v1/produce`. It cannot browse the graph, cannot write nodes, cannot link
anything. The MCP server, meanwhile, is read-only twice over (executeRead +
denylist) even for the owner role — owner vs friend differs only in
presigned-attachment access. Your ask (owner read/write + a
describe-a-past-trip skill) is designed below.

### S5 — MCP and publisher disagree about drop-zone content
The West Falmouth porch note publishes to the blog with its text and
`coords: null`, but the MCP `get_timeline` **drops the row entirely** (any
in-zone coordinate kills the row). A friend's agent literally cannot see a
note the public blog shows. Deliberate err-private vs. inconsistent surface —
worth a decision. (The journey test pins the current behavior and labels it.)

### S6 — No trip pause; the coffee stop is indistinguishable from a dropout
"Pause the trip and sit still" has no event type. The Pie In The Sky dwell
exists only if Flink (MSF) is running — and `just live-up` is manual, billed,
and off by default. `@bot interview` will nag you about your own coffee
break. Cheap fix: `trip_pause`/`trip_resume` marker events (client button →
`:Marker`, interview gap-finder skips paused spans). The journey test carries
an `it.todo` for this.

### S7 — `llm_exchange` never reaches the published page
`PUBLISHED_EVENT_TYPES` is `note|photo|audio|bot_reply|markers` — your SF
recap to the LLM shows up in MCP timelines but never on the blog. Probably
the right privacy default, but it's currently an accident of a whitelist,
not a decision. (Pinned by the journey test.)

### S8 — Retro photo import can't happen from the phone
EXIF is stripped at every live boundary (app re-encode, publisher sharp
re-encode — correct), and the ONLY EXIF reader is the desktop CLI
`tools/import-photos.ts`. There is no share-from-iOS-Photos path (§10.2
in-app importer is unbuilt), so "push photos one by one by sharing from
Photos" has no landing zone today. Design below.

### S9 — No `workout` type (Apple Watch swim)
Skipped-not-failed per your instruction: `it.todo` in the journey test.
HealthKit is a heavy consent surface (see the hardware appendix in
`app/README.md`), but the *event type* is a five-line server-side addition
when wanted.

### S10 — Batch uploads can't carry attachments
The late-photo case had to post one-by-one (`events` batch mode rejects
files). Fine at this scale; worth knowing before a 40-photo signal-restored
flush on a Peter Pan bus.

### S11 — The "CI-blocking" coverage gates aren't actually wired
CLAUDE.md and PRD §15 declare the coverage thresholds CI-blocking, and the
vitest configs define them — but `backend.yml` runs `npm test` **without
`--coverage`**, so nothing enforces them. `services/shared` sits at **75.6%
lines on main**, already below its own 80% gate (culprit: `graph.ts`, whose
driver wiring is only exercised by other workspaces' harnesses). This branch
raises shared to 79.5% incidentally; the real fix is `vitest run --coverage`
in CI plus a shared-workspace graph client test.

### Environment seams (this sandbox, not the product)
Docker Hub's blob CDN, ArcGIS/boston.gov, docker.redpanda.com, and Gradle's
plugin portal are all blocked by the session egress policy. Workarounds used:
`mirror.gcr.io` for neo4j/ryuk/redpanda images. Flink tests could not run
here (plugin portal) — they remain CI-covered. The West End polygon is
hand-traced; swap in the real BPDA GeoJSON when fetched (endpoint documented
in the fixture).

## Boston GIS findings

Authoritative West End boundary: **BPDA Neighborhood Boundaries** —
`data.boston.gov/dataset/bpda-neighborhood-boundaries`, ArcGIS query:
`services.arcgis.com/sFnw0xNflSi8J0uh/arcgis/rest/services/Boston_Neighborhoods/FeatureServer/0/query?where=Name='West End'&outSR=4326&f=geojson`.
North Station's commuter platform (42.36664, −71.06196) sits inside the
polygon near its NE edge — the decoy is inside the zone, which is why
`zoneVerdict` exempts mask targets.

Other datasets worth wiring in later (all Analyze Boston / BostonMaps):
street-tree inventory ("what tree am I under"), Boston Bike Network
(snap tracks / score protectedness), Freedom Trail geometry (auto-tag
captures), public art points (proximity pings), food-truck schedule
(time-aware hints), historic districts (auto-tag), Bluebikes docks (mode
inference), Open Space polygons (classify dwells as "in a park" — pairs
beautifully with privacy zones and §14's `:Place` backlog item).

## Enhancement scaffolding (deferred, but shaped to fit)

1. **Owner-write MCP tier without breaking the one-write-path invariant.**
   Don't give MCP a graph write connection. Add owner-role tools —
   `create_note`, `link_events`, `import_photo` — that emit envelopes through
   `/v1/produce`. Kafka stays the only path between ingest and consumers;
   the graph stays a disposable projection; `just replay` keeps working.
2. **Describe-a-past-trip agent skill.** Ship as an MCP prompt (they already
   surface as slash-commands) driving: `import_photo` (base64 ≤4 MB now,
   presigned two-phase per §14 later) → produce-side `exifr` extraction *at
   the import boundary only* → `:Photo:Geo:Imported` via the existing splice;
   then `create_note` with `meta.aboutTripId`.
3. **`ABOUT` edges for semantic linking.** Backdated notes today splice by
   `createdAt` only; `meta.recalledAt` exists but nothing links a note to the
   trip/event it is *about*. One writer branch: `meta.aboutTripId` /
   `meta.aboutEventId` → `(:Note)-[:ABOUT]->(:Trip|:Event)`. Replay-safe,
   splice untouched, and the viewer gains "memories of this trip" for free.
4. **`trip_pause`/`trip_resume` markers** (S6) — also makes the interview
   gap-finder honest about intentional silence.
5. **`workout` type** (S9): CANONICAL_TYPES + `:Workout` label + optional
   `:Geo`; HealthKit capture whenever the consent lift feels worth it.
6. **Zone sync hardening** (S1/S2): UUID ids, per-zone-tolerant client
   decode, PUT version guard, app polygon + mask-aware capture.
7. **`:Place` enrichment from open GIS** (§14 backlog): the datasets above
   become `(:Event)-[:NEAR]->(:Place)` — the graph shape already anticipates
   it.

## Test inventory added

- `services/shared/test/zones.test.ts` — polygon parse/closure, ring
  refinement vs circle, boundary-errs-private, `zoneVerdict` matrix, mask
  target exemption.
- `services/publisher/test/scrub.test.ts` — mask relocation, masked-run
  collapse (route-only), stays don't collapse, drop-wins overlap.
- `services/mcp/test/scrub.test.ts` — row rewrite (canonical + legacy keys,
  nested), aliased-pair drop, LineString substitution + collapse.
- `services/responder/test/respond.test.ts` — decoy (not the real block)
  reaches the model prompt.
- `services/api/test/zones.test.ts` — polygon+maskTo round-trip through
  `PUT /v1/privacy-zones` (with the UUID-id caveat inline).
- `services/mcp/test/journey-july4.int.test.ts` — the route itself, plus
  four `it.todo` markers for S6/S8/S9 and the KG-connected LLM.
