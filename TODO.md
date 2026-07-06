# Wandering OS — human task board

The running list of things **only Mike can do** — physical device, external
accounts, consoles, credentials, and product decisions Claude can't make from
a sandbox. Check a box (`[ ]` → `[x]`) when done and tell Claude; this is the
precursor to a Jira board (Atlassian MCP server) — each `### T-NN` maps to a
future ticket.

Legend: **P0** blocks the July 4th route working on the real phone · **P1**
correctness/privacy follow-ups · **P2** enhancements & nice-to-haves.
"Source" points at where the need was found.

---

## Now — July 4th route on real hardware

- [ ] **T-01 · P0 · Mint UUID-id privacy zones and PUT them.** The shipped app
  decodes zone `id` as a `UUID`; the West End / West Falmouth fixtures use
  slug ids, which the phone rejects (whole list nils, silently). Create the
  real zones with `crypto.randomUUID()` ids (start from
  `services/shared/fixtures/zone-west-end.json`, swap in the real BPDA polygon
  — see T-09) and `PUT /v1/privacy-zones` with the owner token.
  _Source: report S1._
- [ ] **T-02 · P0 · Decide capture-drop vs. mask for live West End capture.**
  Today the phone drops in-zone fixes before upload, so "everything masks to
  North Station" can't happen for live capture — only retroactively at the
  server. Decide: (a) accept server-only masking (live West End stays a gap,
  masks appear only on publish), or (b) greenlight the app change (T-11) so
  maskTo zones upload and the server masks. Claude can build (b); the call is
  yours. _Source: report S2._
- [ ] **T-03 · P0 · Flash the current build to the iPhone before the trip.**
  `just flash Release` (or Xcode ⌘R). Confirm Developer Mode is on and the
  provisioning profile is valid — a free personal team's profile expires
  after 7 days and the app stops launching mid-trip. _Source: PRD §4.8._
- [ ] **T-04 · P0 · Point the phone's Settings at the deployed API and drain a
  test event.** Verify a note round-trips (Outbox → produce → Inbox) before
  relying on it in the field. _Source: PRD §5.8 acceptance._

## Standing infrastructure (one-time, see docs/GETTING_STARTED.md)

- [ ] **T-05 · P0 · Confluent Cloud**: Basic cluster us-east-1, create the
  three topics, mint a cluster API key. Put key/secret into
  `WosBusStack ConfluentSecret`.
- [ ] **T-06 · P0 · Neo4j AuraDB**: one Professional (prod) instance. Put
  URI/password into `WosGraphStack AuraSecret`. (CI + local tests use a Neo4j
  testcontainer — no Free instance needed.)
- [ ] **T-07 · P0 · Anthropic API key** with a $10/mo workspace spend cap →
  `WosBotStack` secret. This is the key the `@bot` responder uses.
- [ ] **T-08 · P1 · Custom domain DNS**: delegate the four name servers from
  the web stack's `NameServers` output. _Source: docs/GETTING_STARTED.md §4.7._

## Privacy & correctness follow-ups (this branch surfaced them)

- [ ] **T-09 · P1 · Fetch the authoritative West End polygon.** This sandbox's
  egress blocked ArcGIS/boston.gov, so the committed ring is a hand-traced
  approximation. From an unrestricted network, fetch the BPDA polygon
  (endpoint in the fixture's `_provenance`), and replace the `polygon` array
  in `zone-west-end.json`. Do the same for West Falmouth if you want a precise
  village boundary. _Source: report "Boston GIS"._
- [ ] **T-10 · P1 · Decide the MCP-vs-blog drop-zone asymmetry.** A note
  captured in a drop zone publishes to the blog (text, null coords) but is
  dropped *entirely* from MCP `get_timeline`. Friends' agents can't see what
  the public page shows. Decide the intended behavior; Claude implements.
  _Source: report S5._
- [ ] **T-11 · P1 · Approve the app zone changes** (needs a Mac + Xcode to
  build/test; can't be done from the Linux sandbox): polygon support in
  `ZoneFilter`, maskTo-zones-upload-instead-of-drop, per-zone-tolerant
  decoding, and a version guard so a stale PUT can't clobber server zones.
  _Source: report S1/S2._
- [x] **T-12 · P2 · Wire the coverage gates into CI.** The thresholds are
  declared CI-blocking but `backend.yml` runs `npm test` without
  `--coverage`; `services/shared` is already under its own 80% gate on main.
  Add `--coverage` and backfill a `graph.ts` test. _Source: report S11._
  (coverage gates run in CI — backend.yml --coverage; verified 2026-07-06)

## Product decisions for deferred enhancements

- [ ] **T-13 · P2 · Approve the owner-write MCP tier + describe-a-past-trip
  skill.** Owner-role tools (`create_note`, `link_events`, `import_photo`)
  that emit through `/v1/produce` (Kafka stays the only write path), an
  `ABOUT` edge for semantic links, and share-from-Photos → EXIF import.
  This is the answer to "does the LLM connect to the KG" — say go and Claude
  designs/builds it. _Source: report S4 + enhancements 1–3._
- [ ] **T-14 · P2 · Approve `trip_pause`/`trip_resume` markers.** So the Pie
  In The Sky coffee stop isn't indistinguishable from a dropout and `@bot
  interview` stops nagging about intentional silence. _Source: report S6._
- [ ] **T-15 · P2 · Prioritize `workout` type (Apple Watch swim).** HealthKit
  is a heavy consent surface; the event type itself is small. Say when it's
  worth the lift. _Source: report S9._
- [ ] **T-16 · P2 · Pick open-GIS `:Place` enrichment sources.** Street trees,
  Freedom Trail, public art, food trucks, historic districts, Open Space —
  which become `(:Event)-[:NEAR]->(:Place)` first? _Source: report "Boston GIS"._

## Meta

- [ ] **T-17 · P2 · Stand up the Atlassian MCP server** and migrate this board
  to Jira; keep this file as the human-readable mirror or retire it.

---

<sub>Maintained with Claude. When you check something off, mention it and
Claude will act on any follow-up it unblocks.</sub>
