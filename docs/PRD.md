# Wandering OS v1.2 — "First Trip" PRD

**Owner:** Mike · **Date:** 2026-07-02 · **Status:** Ready for build · **Supersedes:** v1.1

**Changelog v1.0 → v1.1:** Kafka replaces SQS as the event bus (S3 demoted to archive/system-of-record); Flink added as WB-8 (stay-point detection + live stats); Neptune is now permanent, always-on infrastructure; graph labels redesigned (`:Fix` → `:Geo` + per-modality labels, spatial edges renamed `TRACK`); privacy zones extended to lodging with in-app creation; WB-7 added (retroactive photo import + gap-fill); live/archived publishing modes + in-app blog mirror; WB-9 added (on-device intelligence — new iPhone confirmed); per-component GitHub Actions pipelines; device flash script; full TDD testing strategy.

**Changelog v1.1 → v1.2:** graph provider is now decision **D-3** with **Neo4j AuraDB Professional as the default** (`graphMode=neptune` preserved as the stay-in-AWS alternative); §16 rewritten as a full **FinOps section** — scenario cost model (lowkey vs viral), provider landscape with verified pricing (graph, Kafka, Flink, Snowflake sidebar), data-transfer map, budgets/monitoring/tagging machinery, monthly review ritual, and a kill-switch runbook.

**Amendment 2026-07-04:** dropped the dedicated **AuraDB Free** CI instance — CI and local integration tests run against an ephemeral **Neo4j 5 testcontainer**; `WOS_GRAPH_URI`/`_USER`/`_PASSWORD` remain an optional override to point a single run at an external graph. Prod is unchanged (AuraDB Professional, D-3).

---

## 0. How to use this document

Organized into **work blocks (WB-1 … WB-9)**, each independently shippable, with a session order in §16. Hand Claude Code one block per session using the prompts in §16.3. Sections §2–§3 (architecture + event contract) are shared context — include them in every session.

---

## 1. Context, goal, and definition of done

### 1.1 Where things stand

The iOS field app (v0.1.0, SwiftUI, iPhone 12 Pro / iOS 26.5) captures notes, single locations, location streams, photos+captions, audio+transcript, BLE byte streams, and sensor snapshots. It has an Outbox with per-event status/error display, an unwired Inbox tab, and Settings with produce/consume endpoints + bearer token. Events POST as `multipart/form-data`. ~170 events from the SF / AI Engineer World's Fair wander are sitting in the Outbox — **that is trip zero**, and it backfills the moment the produce endpoint goes live.

### 1.2 Goal

> Phone captures events → Kafka event bus → S3 archive + Neptune knowledge graph (spatial track + temporal spine) → an always-on MCP server lets friends' AI tools query trips → "@bot" messages get Claude replies back in the phone's Inbox → a published web page shows each trip as a brushed-and-linked map + slideshow, **live while the trip is running** → old photo archives import retroactively as first-class trips.

Secondary but explicit goal: **this project is the Kafka + Flink upskilling vehicle.** Where a simpler primitive would do, the design still uses the real event-streaming pattern, and teaching notes are embedded where the concepts bite (partitioning, consumer groups, at-least-once, watermarks, savepoints).

### 1.3 Design tenets

1. **Kafka is the bus; S3 is the tape; the graph is a projection.** Every event flows through the `wos.events.v1` topic. An archiver consumer persists each envelope to S3 (attachments go to S3 directly at ingest). Cheap Kafka tiers have finite retention, so **S3 remains the permanent system of record**; replay = read S3, re-produce to Kafka. Neptune is always rebuildable.
2. **Events are the only write path.** Bot replies, trip summaries, retro-imported photos, Flink-derived stays — everything is an event on the bus. No side doors.
3. **The graph is always on.** It *is* the AI-native blog — friends' agents and the published viewer can hit it 24/7. Cost is accepted and actively managed (§16); the provider is decision D-3 (§16.2).
4. **Spartan graph, two spines.** A **spatial track** (chain of `:Geo` nodes via `TRACK` edges) and a **temporal spine** (chain of `:Event` nodes via `NEXT` edges, bucketed under `:Day`). Primary query: follow a chain of movements through space and time. No landmark enrichment in v1.
5. **Outsiders read, owner writes.** Friend access is read-only, enforced at IAM, not just in code.
6. **Time is capture time.** Device `createdAt` is authoritative for ordering and graph placement; `receivedAt` is diagnostics. This is what makes backdated gap-fill and retro import work through the unchanged pipeline.
7. **Backward compatible with the shipped app.** The server accepts the v0.1.0 payload forever.

### 1.4 Definition of done (demo script)

1. **Start Trip** on the phone → `trip_start` event.
2. Walk with a stream on the Stroll profile; photo captioned `@bot what do you think of this place?`; a note.
3. Events drain → 202s → archived in S3 → nodes/edges in Neptune within ~30 s.
4. Inbox shows a Claude reply < 60 s; the reply is a `:Reply` node with `REPLIES_TO`.
5. The trip page shows **LIVE**, updating within ~2 min of each capture; the in-app Blog tab shows the identical page.
6. A friend's Claude answers "Where was Mike around 2pm and what did he see?" via MCP.
7. **End Trip** → summary prompt → `trip_summary` + `trip_end`; page flips to archived mode.
8. `tools/import-photos.ts` on a folder of old geotagged photos → a fully browsable archived trip, no app involved.
9. In owner mode on the viewer, insert a backdated note into a gap → it splices into both spines and appears in place.
10. `just replay --trip <id> --reset` rebuilds the trip's subgraph from S3, byte-for-byte counts.

---

## 2. System architecture

```mermaid
flowchart LR
  subgraph Phone["iPhone field app (Swift)"]
    CAP[Capture] --> OB[Outbox]
    IB[Inbox]
    BLOG["Blog tab (WKWebView)"]
  end

  OB -->|"POST /v1/produce (multipart)"| PAPI["API GW + produce λ"]
  PAPI -->|attachments| S3[("S3<br/>archive + assets")]
  OB -->|"files over 4 MB: PUT through a link<br/>from POST /v1/uploads"| S3
  PAPI --> LED[("DynamoDB ledger<br/>idempotency + trip state")]
  PAPI -->|"envelope, key=tripId"| K[["Kafka<br/>wos.events.v1"]]

  K --> ARC["archiver λ (ESM)"] --> S3
  K --> GW["graph-writer λ (ESM)"] --> NEP[("Graph DB — AuraDB Pro (default)<br/>always-on, Cypher · D-3")]
  GW -->|"@bot detected"| KB[["wos.bot.jobs.v1"]]
  K --> FLK["Flink (MSF)<br/>runs while live"] --> KD[["wos.derived.v1"]]
  KD --> GW
  GW -->|"each record once stored, trip_delete first,<br/>edits and deletes also when the write fails"| KG[["wos.graphed.v1"]]
  KG --> LP["live-publisher λ (ESM)"] --> WEB[("S3 + CloudFront<br/>data.json · live.json · assets")]

  KB --> BOT["responder λ"] --> ANT["Anthropic API"]
  BOT -->|"bot_reply via produce"| PAPI
  BOT --> INB[("DynamoDB inbox")]
  IB -->|"GET /v1/consume"| CAPI["consume λ"] --> INB

  NEP --> MCP["MCP server λ (always-on)"] -->|"via CloudFront /mcp"| FR["Friends' AI clients"]
  NEP --> PUB["publisher (final pass)"] --> WEB
  WEB --> BLOG
  WEB --> FRW["Friends' browsers"]
```

**Kafka teaching note #1 — why the bus earns its keep here:** independent consumer groups (archiver, graph-writer, Flink) read the *same* stream at their own pace. That fan-out is the thing SQS can't do cleanly. The live blog reads `wos.graphed.v1` instead, where the graph-writer forwards each record once it is stored, so a page never renders from a graph that lacks the event. A `trip_delete` is forwarded before its batch is written, and an edit or delete also when that write fails, so the pages follow what the owner changes and removes while the graph is unreachable too. Partition key = `tripId` makes the partition the ordering domain: everything in one trip is totally ordered, trips are parallel — the Kafka-native replacement for SQS FIFO message groups.

**Repo layout** (npm workspaces + Gradle + Xcode):

```
wandering-os/
├── CLAUDE.md                # §16.2
├── docs/PRD.md              # this file
├── .github/workflows/       # {backend,web,flink}-{ci,deploy}.yml · app-ci.yml (§13)
├── app/                     # SwiftUI app (WB-1)
├── infra/                   # CDK, TypeScript — stacks in §5.1
├── services/
│   ├── shared/              # zod event schema, kafka client, dual-dialect graph client (aura default | neptune), auth, zones
│   ├── api/                 # produce, consume, privacy-zones handlers
│   ├── graph-writer/        # ESM consumer + splice logic
│   ├── archiver/            # ESM consumer → S3
│   ├── live-publisher/      # ESM consumer → data.json/live.json
│   ├── responder/           # bot (WB-5)
│   ├── mcp/                 # WB-4
│   └── publisher/           # final-pass publish (WB-6)
├── flink/                   # Java 17 + Gradle, wos-stream-intelligence (WB-8)
├── web/                     # Vite + React viewer (WB-6)
├── tools/                   # replay.ts · import-photos.ts · fixtures.ts · mint-token.ts · flash.sh
└── justfile
```

---

## 3. Event contract v1 (shared context for every session)

### 3.1 Transport

`POST /v1/produce` as `multipart/form-data` — parts: `event` (JSON envelope) **or** `events` (JSON array, batch, no file parts), plus optional `attachment` (binary, content-type + filename). Auth: `Authorization: Bearer <owner-token>`. Responses: `202 {"eventId","duplicate","seq"}` (`seq` = the receipt ULID, the ORIGINAL one on duplicates, so idempotent consumers can key follow-up writes on it) or `4xx {"error":"short actionable reason"}` (rendered verbatim in the app's "Last error"). By default the app compresses photos to ≤ ~2 MB and videos to 720p MP4 (D-1, §4.4). It sends a file over 4 MiB through `/v1/uploads`, one event at a time; its batches carry no references.

**Attachments** reach S3 in one of two ways, by size:

| Size | Transport | Cap |
|---|---|---|
| ≤ 4 MB | The `attachment` file part of a single-event post | **4 MB** (API GW→Lambda ~6 MB sync payload minus base64 inflation) |
| > 4 MB | `POST /v1/uploads` returns a one-hour presigned S3 PUT link (§5.4a); the client PUTs the file to S3, then posts the event with `"attachment": {"uploadKey": "uploads/<eventId>/attachment.<ext>"}` in the envelope JSON and no file part | **250 MB**; 50 MB for images |

`attachment.uploadKey` is read from canonical envelopes, single or as items of an `events` batch, and is dropped before the ledger, Kafka and the archive. Consumers see `meta.s3Key`, `meta.mime` and `meta.bytes` for either transport. A referenced upload that is absent from the bucket answers `409 {"error","code":"upload_missing"}`.

### 3.2 Envelope

```json
{
  "schema": 1,
  "eventId": "uuid (client) — idempotency key",
  "type": "note | location | location_stream | photo | video | audio |
           sensor_snapshot | bluetooth | llm_exchange | trip_start | trip_end |
           trip_summary | trip_pause | trip_resume | workout | bot_reply | stay |
           event_edit | event_delete | trip_delete",
  "createdAt": "ISO8601 UTC — capture time, authoritative",
  "tzOffsetMin": -420,
  "tripId": "uuid | null",
  "streamSessionId": "uuid | null",
  "text": "caption / note / question / summary",
  "meta": {
    "device": { "…" },
    "importedAt": "ISO8601 — set by retro importer",
    "recalledAt": "ISO8601 — set on backdated gap-fill notes",
    "replyTo": "eventId — bot_reply only",
    "targetEventId": "eventId — event_edit and event_delete only",
    "newCreatedAt": "ISO8601 — event_edit only: the target's new capture time",
    "place": "{lat, lon} | null — event_edit only: the target's new coordinates, or none",
    "publishWhileLive": "false — trip_start only, sent when the app's \"Publish while live\" switch is off; absent means publish (§9.3)",
    "draftCaption": "string — WB-9 on-device draft, optional",
    "tags": ["string — WB-9, optional"],
    "…type-specific (lat/lon/alt/hAcc for location types and any 'Include Location' content capture (§4.10), width/height for photo, …)"
  }
}
```

`workout` events come from the Apple Watch workouts the app imports (§4.12). They carry no coordinates, so the graph places each one by its `AT` fix, unless an edit gives it a place.

**Edits and deletes.** `event_edit` and `event_delete` act on the event named in `meta.targetEventId`. Both are ordinary events: archived, replayed, idempotent, and accepted before their target arrives. The archive keeps the original.

- `event_edit` replaces the text (`text`, where `null` leaves it), the time (`meta.newCreatedAt`) or the place (`meta.place`: `{lat, lon}`, or `null` to remove the event's own coordinates) of its target, and changes at least one of them. The place is nested so that readers of `meta.lat` and `meta.lon`, Flink among them, never take an edit for a fix.
- Text, time and place each come from the newest edit that carries them, by `createdAt`, then `seq`. A delete is final.
- `note`, `photo`, `video`, `audio`, `workout` and `location` events can be moved, and a `location` cannot lose its place. Trip markers, stream fixes, sensor snapshots, bluetooth, `llm_exchange`, `bot_reply` and stays keep their time and place, and a trip cannot lose its `trip_start` or `trip_end`. The API refuses a new time more than five minutes in the future, and one outside the trip's dates when the target has arrived.
- A place set by an edit counts as the event's own coordinates: the event joins the route (§3.3), and every friend-facing surface applies the privacy zones to it.
- Deleting an event captured with coordinates also removes every stay whose start and exact end enclose its capture time, because Flink computed the stay from it. The API stores that time in the ledger with the delete, so a stay that arrives later is dropped as well. A move leaves the stays as Flink computed them.
- Deleting a question to `@bot` also deletes every `bot_reply` that names it in `meta.replyTo`, whether the reply arrived before the delete or after it. Every consumer applies the rule (`revisionFor` in `services/shared`): the graph-writer removes the replies it finds by the `replyTo` on their nodes, their `REPLIES_TO` edges or the reply id derived from the question's, the publishers, the MCP server and `GET /v1/consume` leave them out, and a replay or an archive read drops them. Edits of the question leave the reply.

`services/shared/README.md` has the table of types.

**Deleting a trip.** `trip_delete` removes a whole trip from the graph, the published pages, the atlas and MCP. It names the trip in `tripId`, with `text: null`, an empty `meta` and no attachment, and it cannot itself be edited, deleted or published. Its tombstone is `deletedAt` on the ledger row `TRIP#<tripId>/STATE`, written together with `visibility: hidden` before the event reaches Kafka, so every guard for hidden trips applies at once; the first time is kept. Events of the trip that arrive later are accepted and archived, and the consumers ignore them. The app (§4.1) and the website's owner mode (§9.4) send a `trip_delete` only for a trip that has ended, once the owner has confirmed it. The phone that sends one sends no other event of the trip from then on, and any other phone stops once `GET /v1/trips/{tripId}` answers `410` (§4.7). **Decision: the archive keeps a deleted trip's events, its `trip_delete` and the uploaded originals**, and a replay leaves the trip deleted (§6.3). The API has no undo: publishing a deleted trip answers `410` (§5.6), and docs/UNPUBLISH_PLAN.md has the manual restore.

**Back-compat (hard requirement):** the shipped v0.1.0 app sends only `text` + `meta`. The produce λ synthesizes: `eventId = uuidFrom(sha256(rawBody))`, `createdAt` from `meta.timestamp` or receipt time, `tripId` from the ledger's active-trip window, `tzOffsetMin = null`. Keep a captured real payload as a golden test fixture forever.

### 3.3 Label taxonomy (graph identity of each event)

Every node gets `:Event` **plus a modality label**, plus cross-cutting labels where they apply (Neptune openCypher supports multi-label nodes):

| Dimension | Labels |
|---|---|
| Modality | `:Note` `:Location` `:Photo` `:Video` `:Audio` `:Workout` `:Sensor` `:Bluetooth` `:Llm` `:Reply` `:Marker` (trip_start/pause/resume/end/summary) `:Stay` |
| Cross-cutting | `:Geo` — node carries its **own** coordinates → member of the spatial track |
| | `:Imported` — retro-imported or backdated provenance |
| | `:Derived` — system-generated (Flink stays, WB-9 chapters) |

The `type` property is retained verbatim for exactness; labels exist for query ergonomics (`MATCH (p:Photo:Geo)`). Examples: a live stream tick = `:Event:Location:Geo`; a geotagged 2019 photo = `:Event:Photo:Geo:Imported`; a Flink dwell = `:Event:Stay:Geo:Derived`; a note captured with **Include Location** (§4.10) = `:Event:Note:Geo`. Any content event may carry its own fix in `meta` and become `:Geo` — coordinates in meta make it a track member like any location tick.

**Terminology note:** the GNSS term of art for a position sample is, ironically, a *fix*; GPX vocabulary calls recorded samples *trackpoints* and deliberate marks *waypoints*. We adopt `:Geo` as the explicit membership label and name the spatial chain **`TRACK`** — which also makes GPX export a trivial future MCP tool.

### 3.4 Identifiers, ordering, bot trigger

Client `eventId` = UUIDv4 (dedupe only), except for an imported Apple Watch workout and its route fixes: their ids derive from the workout's HealthKit UUID through `uuidFromSha256` (version 8, §4.12), so reading a workout again repeats them. The produce λ stores it, `meta.targetEventId` and `meta.replyTo` in lower case, the spelling under which an edit or delete looks for an event's ledger row, graph node and files. Server assigns a **ULID** `seq` at receipt (Inbox cursors, tie-breaking). Ordering and graph placement use device `createdAt` (tenet 6), or the time an `event_edit` gave the event (§3.2). **Bot trigger:** any inbound event whose `text` starts with `@bot` (case-insensitive), never fired by `type = bot_reply`.

---

## 4. WB-1 — Mobile app polish (Swift)

*Flight-friendly: builds locally. Adapt to the actual codebase structure found in `app/`.*

### 4.1 Trips
1. `TripManager` (`@Observable`, persisted): active trip `{id, name, startedAt}`.
2. **Start Trip** (Capture header): sheet, name pre-filled `"<Locality> · <Mon YYYY>"` from reverse-geocode → `trip_start`, with `meta.publishWhileLive: false` when the Settings switch "Publish while live" is off (§9.3). Active-trip banner on Capture/Outbox.
3. **End Trip**: optional summary sheet ("Skip" allowed) → `trip_summary` (if written) + `trip_end` 2 ms later, so the pair keeps its order on the wire, where timestamps are rounded to the millisecond. The sheet closes at once, and ending stops location tracking (§4.3).
4. Every event stamped with `tripId`, `tzOffsetMin`, fresh `eventId`; streams stamp `streamSessionId`.
5. Outbox grouped by trip; "Untripped" section for the rest. Unsent work
   (pending/sending/failed) stays prominent at the top; sent history tucks
   into per-trip **"Sent · N"** sections, collapsed by default (expansion is
   per-visit, not persisted).
6. Delete semantics are honest about what's at stake: removing a **sent**
   event is "Remove from phone" — local-only, the event stays archived
   server-side (a per-section "Clear sent" action batches the same with one
   confirm). Deleting an **unsent** event destroys the only copy, so it sits
   behind a destructive confirmation.
7. **Editing after posting**: the detail screen's edit sheet changes what the type allows (§3.2): the text of notes, locations, photos, videos, voice memos, workouts, trip names and trip summaries, and the time and place of notes, locations, photos, videos, voice memos and workouts. All of these but a location can also lose their place. The time picker works in the zone the event was captured in, within the trip's dates or up to now, and keeps the original seconds. The map picker refuses a spot inside a privacy zone without a decoy, or with one the server may not have yet, by the capture rule (§4.6 layer a), and accepts one inside a zone with a decoy, which the page then shows. Save sends one `event_edit` with only the changed fields, so a move carries no text; an event never sent changes in place and goes out with its new values. The phone shows an event as the server has it, with the edits still on their way on top. An edit the API refuses stays in the Outbox with its reason, and the event goes back to what the server has, as it does when the owner discards an edit. The detail screen asks `GET /v1/events/{eventId}` when it opens, so an edit made on the website shows there, and an event deleted on the website says so and can only be removed from the phone.
8. **A trip deleted on another device** (§3.2): when the Outbox or the
   Inbox opens, it asks `GET /v1/trips/{tripId}` about each trip that its
   events or replies name, until it has had one answer about the trip since
   launch. The active trip is checked as in §4.7. A `410` marks the trip
   deleted. Its events, unsent edits and deletions included, move into one
   collapsed **"Trip deleted · N"** section whose rows read "Trip deleted";
   none of them is sent, an edit to one changes the phone only, and "Clear
   sent" removes them all, sent or not, behind one confirm that offers no
   "Delete everywhere". The replies to its questions leave the Inbox
   (§4.5).
9. **Deleting a trip** (§3.2): the Outbox offers "Delete trip…" in the
   section menu of a trip that has ended; the menu of the trip under way says
   to end it first. The question names the trip and counts its events on the
   phone, those never sent, and those the server has not confirmed.
   Confirming queues one `trip_delete`, which goes out ahead of everything
   else that waits, and marks the trip deleted as in item 8. The trip's
   events leave the phone, files included, and the replies to its questions
   leave the Inbox, once the server accepts the `trip_delete`; an event saved
   into the trip after the confirmation stays. A
   refusal brings the trip back as it was, and so does discarding the
   `trip_delete` while the server cannot have it. After an attempt that may
   have arrived it cannot be discarded, because a deleted trip has no undo.
   Until the server has the `trip_delete`, an edit or a "Delete everywhere"
   of one of the trip's events is queued with the trip and goes out if the
   trip comes back, and the screens that offer them say so.
10. **A capture saved after its trip was deleted**: a capture belongs to the
    trip under way when it is saved. With none under way, it belongs to the
    one under way when its screen opened if that trip is marked deleted, and
    stays on the phone with it. Sent without a trip, it would be published as
    a stray (§9.7). A library item, and a voice memo sent on a later visit,
    belong to the trip that was under way when they were made (§4.10).
11. **A capture whose file the phone cannot store**, as when it is full, is
    neither saved nor sent. Its screen stays open and says so.

### 4.2 Maps instead of JSON
1. `location` detail: MapKit `Map` with marker; raw metadata collapses behind a disclosure.
2. Stream detail: `MapPolyline` of the whole session, current fix highlighted; footer stats (fixes, duration, km, avg hAcc).
3. Outbox collapses contiguous stream fixes into one session row ("Location stream · 47 fixes · 1:26–1:41 PM").

### 4.3 Location engine: battery vs accuracy profiles
Replace the fixed 2 s timer — at 2 s the cellular radio never sleeps, and radio (not GPS) dominates drain. Use `CLLocationUpdate.liveUpdates` with **distance-based** capture and **batched upload**:

| Profile | desiredAccuracy | distanceFilter | activityType | Rough drain* |
|---|---|---|---|---|
| **Stroll** (default) | nearestTenMeters | 12 m | otherNavigation | ~4–6%/hr |
| **Transit** | hundredMeters | 100 m | automotiveNavigation | ~1–2%/hr |
| **Precision** | best | 5 m | fitness | ~8–12%/hr ("battery hungry") |
| **Camp** (auto) | significant-change | – | – | ~0 |

*Estimates — measure on-device, revise labels.*

- Auto-camp: speed < 0.5 m/s for 5 min → significant-change monitoring; `CMMotionActivityManager` resumes the profile. Camped = emit nothing (the graph infers dwell from the gap; Flink names it, §11).
- **Batched flush:** buffer fixes; flush as one `events` batch every 60 s OR 20 fixes OR immediately when any other event is captured. One radio wake per minute instead of thirty.
- **Trips switch tracking off:** pausing or ending a trip stops tracking and flushes the buffer, and the `trip_pause` or `trip_end` goes out once that batch, and any other request carrying fixes the phone took that is already on its way, has an answer. The order matters at the end: the live-publisher rebuilds the page on `trip_end` and skips rebuilds for the next 45 s. Fixes whose send failed wait out their backoff and can arrive after the marker, and so can the route of a workout (§4.12), which can take many requests and holds no marker back. With auto-send off the fixes wait on the phone for "Send all", and the `trip_end` goes out without them. Resuming restarts tracking when the pause stopped it. Tracking switched on with no active trip runs until it is switched off or the app stops.
- **A launch during a trip goes on tracking** when tracking was on as the app stopped, as a new stream session. It starts in `didFinishLaunching`, before any screen: after a crash, or when the app was ended for memory, iOS launches it in the background for the next position, and the app can take up its `CLBackgroundActivitySession` again only in the first seconds. After a swipe in the app switcher nothing is recorded until the owner opens the app. HealthKit can launch the app in the background too, for a new workout (§4.12), and tracking follows the same rules then; with no background session left to take up, as after a restart of the phone, the first position comes when the owner opens the app. When the trip is paused, no trip is active, the location permission is gone or privacy zones may be missing on the phone, tracking stays off, at later launches too.
- **Zones before tracking:** while privacy zones may be missing on the phone (§4.6), the switch and a resume leave tracking off as well. The Location screen gives the reason.
- A session begins with a position at most 60 s old, because CoreLocation can first hand over the last one it knew, from before the app was closed or the trip was paused.
- Background: `allowsBackgroundLocationUpdates = true`, `showsBackgroundLocationIndicator = true`, `CLBackgroundActivitySession`; handle auto-pause explicitly.
- Settings: profile picker + live stats row replaces the interval stepper.
- Garmin GLO 2 is MFi — when paired, CoreLocation fixes just get better system-wide; no code path needed.

### 4.4 Upload robustness
1. **Compression default ON** (D-1), as the Media quality setting `Optimized / Original`. Optimized: photos become a long-edge 2048 px JPEG q≈0.8 (~1–2 MB); videos become a 1280×720 H.264 + AAC MP4 (`AVAssetExportPreset1280x720`, up to ~56 MB a minute) whose only metadata is the frame at 0.5 s as an iTunes `covr` cover-art item, the form the publisher's media cleaner reads as a poster. Original: photos at full resolution up to 50 MB, videos as recorded up to 250 MB (§3.1). Library picks keep their originals in Photos; captures made in the app are not saved there. Clips run up to 60 s (the camera stops; a longer library pick is refused), and voice notes stop at 30 min (~14 MB).
2. Exponential backoff + jitter per event; `URLSession` background configuration for attachment sends. An automatic pass over the unsent events ends at the first request without an answer or with an error that is neither a refusal of the event (400, 413, 415, 422) nor a server error (5xx), such as a refused token, and at the second server error in a row. The whole queue then waits, longer after each pass that ends this way, until an event is sent. A single server error leaves only its own request waiting, so one that the server fails each time holds back no other. Edits and deletions go out in batches, and one that has failed three times goes alone, so it holds back no batch either. They go before the captures, also when they are made while a pass runs. After a server error on one of them the captures go next, or one request of a route when no capture waits, and then the others, so a server that fails them all still gets everything else. The routes of workouts (§4.12) go after everything else, the files of item 6 included, because one route can take 15 requests.
3. Wi-Fi-only toggle for attachments > 2 MB. An upload that began on Wi-Fi waits on cellular (`allowsExpensiveNetworkAccess = false`); once the file is uploaded, its event goes out on any network. The flag is set when the upload starts, so after the toggle is turned off a waiting upload goes out on cellular through "Cancel upload" and Send.
4. Drain oldest-first within a trip (writer's fast path benefits; not required).
5. **Screens don't wait for uploads:** a capture screen saves the event, hands it to `EventProducer.submit` and closes. The send runs in a task of its own under `beginBackgroundTask`, so it can finish after the user leaves the app. An attachment of up to 4 MiB sent offline waits in the background `URLSession`, shown as "Sending…", until the network returns; "Cancel upload" on the detail screen, removing the event and deleting its trip each cancel it. After "Cancel upload" the event stays in the Outbox and waits for Send. A larger file first needs a link from `/v1/uploads`, so offline its event shows as failed with the network error and goes out when the network returns.
6. **Files over 4 MiB go by reference** (§3.1, §5.4a), decided by the file's size on disk: the app asks `/v1/uploads` for a link, a second background session (`dev.mbw.BasicEventProducer.attachment-files`) PUTs the file from disk, and the event then posts with `attachment.uploadKey` and no file part. The upload continues while the app is suspended or ended by iOS, which wakes the app to post the event; a force quit cancels it and the next launch starts over. The Outbox and the detail screen show "Uploading 42% of 86 MB", and the detail screen has "Cancel upload". S3's 403, most often for an expired link, gets a new link, produce's `409 upload_missing` uploads the file again, and 400/413/415/422 are final. These events come after the other captures in a pass, so a long upload never delays notes and photos.

### 4.5 Inbox
Poll `GET /v1/consume?cursor=<ulid>` on foreground, after each successful send, and every 2 min while a trip is active. Render `bot_reply` as chat-style cards (question excerpt above reply); tap opens the source event; unread badge; persist cursor.

Per-item read state: every inbox item carries a nullable `readAt` (optional on decode, so pre-`readAt` `inbox.json` archives keep loading). Items sit in a **New** section and stay there while the tab is open — nothing vanishes mid-read; leaving the tab (switching tabs or fully backgrounding the app — transient interruptions like Control Center or a call banner don't count) stamps everything visible as read, and on the next visit those render in a collapsed **Earlier** section (newest first, expansion per-visit). The unread badge is the count of `readAt == nil` items (the legacy single counter migrates once, preserving the badge count). Swipe actions: **Archive** stamps an item read immediately (drops to Earlier); **Delete** removes it from the phone only — bot replies remain archived server-side.

**Deleted trips and questions:** a reply leaves the Inbox once the server has accepted this phone's deletion of its trip or of its question (§3.2), and once the app learns that either was deleted elsewhere: the trip from a `410`, the question from `GET /v1/events/{eventId}` when its screen opens (§4.1). While the deletion waits in the Outbox, or after a refusal, it stays. The app stores the `tripId` each reply carries, so it knows which ones leave with a trip. The server hands out no reply about something deleted (§5.6), but one can be on its way while the deletion is accepted. The app remembers the last 500 events it knows to be deleted and leaves such a reply out.

### 4.6 Privacy zones (home **and lodging**)
Model: `{id, name, center{lat,lon}, radiusM (default 400), kind: home|lodging, polygon?, maskTo?}`, where `polygon` is a `[lon,lat]` ring that replaces the circle and `maskTo` `{lat, lon, name?}` is a public decoy point. Zones are **permanent scrub filters** — a hotel stays sensitive after checkout (the fixes walking to it on night one exist even though capture was suppressed during the stay).

Creation paths:
1. Settings → map long-press → zone (set the West End one first). Tapping a zone opens the editor, which draws a shape of up to 100 points in place of the circle, moves the pin and sets a decoy.
2. **"I'm staying here"** quick action (Capture header while a trip is active): creates a lodging zone at the current fix — the SF-hotel case, two taps.
3. **Auto-prompt:** after an overnight Camp dwell (> 6 h spanning 00:00–05:00 local), next foreground: *"Looks like you stayed near ⟨reverse-geocode⟩ — create a privacy zone here?"*

Enforcement is layered: (a) **client capture-drop** — fixes inside any zone without a decoy, or inside a decoy zone the server has not had for two minutes, are never queued (what never leaves the phone can't leak); content geotags (§4.10) ride the same filter at attach time, with one twist: the event still sends, only its coordinates are omitted — the content survives, the position doesn't; (b) publisher scrub; (c) MCP scrub; (d) live.json scrub. Sync: `PUT /v1/privacy-zones` (owner token) → DynamoDB `zones` table → client pulls on launch; server layers always use the server copy, so scrubbing is retroactive to fixes captured before a zone existed. Dropped fixes leave a route gap by design — the gap is the feature.

**Zones the phone cannot read:** a phone that cannot read every zone it stored, for example after an older version of the app was installed, saves no position until it has them all. Tracking stays off, captures and trip markers go out without a place, an edit cannot set one, and no route of a workout is read (§4.12). A sync brings back the zones that were in sync. A zone or a change the server had not confirmed is lost, so the Privacy zones screen names it and waits until the owner confirms the list. The owner also confirms when the server's list does not go on from the phone's last sync.

### 4.7 Blog tab (in-app mirror)
New tab: WKWebView loading the trip's published URL — **byte-identical to what friends see, by construction.** Pull-to-refresh; LIVE badge when the active trip is live; owner token injected (query param on first load → viewer stores it) so owner mode (§9.4) works in-app. Its configuration sets `allowsInlineMediaPlayback`, so a video plays inside its card (§9.5) instead of full screen. Requires connectivity; capture tabs remain the offline workhorse. During a trip started with **"Publish while live"** off (§9.3), the tab opens the home page and the badge reads HELD, since the server holds the trip's page.

The app asks `GET /v1/trips/{tripId}` (§5.6) about the active trip when it comes to the foreground, when a launch starts tracking again (§4.3), when the network returns during tracking, when the tab opens and on pull to refresh:
- An answer with `holdReleasedAt` releases a held trip on the phone: the tab opens the trip's page and the badge reads LIVE. `withheld` alone decides nothing, because a held trip the owner also hid reads `hidden`.
- The trip takes the answer's `name`, and so does its `trip_start`, unless a rename made on this phone is still on its way. A past trip takes it when the Outbox asks about the trip (§4.1).
- `410` means the trip was deleted on another device (§3.2). The phone ends it without sending `trip_end` or a summary, stops tracking, sends none of its unsent events, and tells the owner once. The Outbox shows the trip as deleted (§4.1).
- A `404`, any other failure or no network changes nothing.

### 4.8 Deploying to the device (`tools/flash.sh`)

One-time prerequisites: (1) Xcode signed into the Apple ID, team selected under Signing & Capabilities, unique bundle id; (2) iPhone: Settings → Privacy & Security → **Developer Mode** on (reboots); (3) plug in via USB, "Trust This Computer". **Strong recommendation: the paid Apple Developer Program ($99/yr).** A free personal team's provisioning profile **expires after 7 days** — the app stops launching mid-trip until re-flashed — and caps you at 3 sideloaded apps. Paid = 1-year profiles. The HealthKit entitlement (§4.12) needs a profile for the app's own App ID: the first signed build registers the App ID with HealthKit and creates that profile, which needs the Mac online and Xcode signed in to the Apple ID.

The script itself — [`tools/flash.sh`](../tools/flash.sh) — is the source of truth (an embedded copy here would drift; one already did). In short: `just flash [Debug]` (default Release) auto-detects the connected iPhone via `devicectl` (`export WOS_DEVICE=<udid>` to override), then builds, installs, and launches the app. Troubleshooting and the manual-Xcode fallback (select the device in the run destination bar, ⌘R) live in the script header and [`app/README.md`](../app/README.md).

### 4.9 Acceptance
- [ ] Start/End Trip round-trips; all events carry tripId + eventId + tzOffsetMin
- [ ] Stream sessions render as polylines; Outbox collapses sessions and tucks sent history into collapsed "Sent · N" sections; deleting an unsent event requires a destructive confirm
- [ ] 30-min Stroll walk: ≤ ~3% battery, ≤ 30 network requests
- [ ] Duplicate send → `duplicate: true`, treated as success
- [ ] Inbox shows a bot reply end-to-end; leaving the Inbox tab tucks read items into "Earlier"; Blog tab renders the live trip
- [ ] "I'm staying here" creates a synced zone; a walk through any zone without a decoy yields zero queued fixes
- [ ] Note captured with **Include Location** inside a privacy zone sends without coordinates; outside a zone it carries them and lands on the map
- [ ] Ending a trip stops tracking; the `trip_end` arrives after the last fixes the phone took and, outside a zone, carries the phone's position
- [ ] Swiping the app closed while a trip is tracked and opening it again goes on tracking without a touch of the switch, with the phone locked too; after a pause or an end it stays off
- [ ] After the app's process is ended during a tracked trip, as a crash or a lack of memory ends it, a walk with the phone locked is recorded before the app is opened again. `xcrun devicectl device info processes --device <name> --search BasicEventProducer` gives the process id, and `xcrun devicectl device process terminate --device <name> --pid <pid> --kill` ends the process
- [ ] A photo taken offline closes its screen at once and sends when the network returns
- [ ] Deleting an ended trip in airplane mode keeps its events on the phone; discarding the deletion brings the trip back; with a network, the page goes and the trip's events leave the phone
- [ ] A note edited on the website shows its new text on the phone once its screen is opened; one deleted there says so
- [ ] A one-minute video recorded with Optimized quality goes out as a 720p MP4 through an upload link, with progress in the Outbox, while the app is in the background; its event lands with the file at `assets/<eventId>/attachment.mp4`
- [ ] An Apple Watch workout recorded during a trip arrives once as a `workout` event of that trip, without coordinates; "Import now" again adds nothing
- [ ] A workout in progress on the watch while its trip is ended and deleted stays in Health once it is finished; "Import now" counts it as outside a trip
- [ ] With routes on, the workout's route arrives as fixes of the trip, without the points in pauses or within 60 s of the phone's own fixes. Points in a privacy zone stay on the phone, except in a zone whose decoy the server has had for two minutes, where they upload and the server moves them to the decoy

### 4.10 "Include Location" content geotags

Every content-capture form (note, photo/video, audio, LLM) gets an **Include Location** toggle, **default ON at each appearance**, with the footer *"Attaches your current position so this capture can appear on the map."* Semantics (all decisions in `CaptureLocationPolicy`, a pure XCTested type; composition in `CaptureGeotagger`):

1. **Fix acquisition — battery first (§4.9 budget):** reuse the freshest fix already in hand (stream engine's last fix or the one-shot service's `latest`) when ≤ 60 s old — no radio wake. Only otherwise request a one-shot, raced against a 5 s timeout. On denial/timeout/error the capture proceeds **without** coordinates — location never blocks or fails a capture. One-shots are single-slot: a newer request supersedes a pending one, which resumes with an error instead of stranding its caller (a stranded await would silently lose the capture behind it).
2. **Privacy (§4.6 layer a):** the fix is checked against the zone filter at attach time. Inside a drop zone the coordinates are omitted but the event still sends (unlike location events, where the whole fix is dropped). Mask zones the server has had for two minutes don't drop client-side — their coords upload for server-side relocation, mirroring `zoneVerdict`; until then a mask zone drops like a drop zone.
3. **Wire shape:** `LocationService.metadata` keys (`latitude`/`longitude`/`horizontalAccuracy`/…) merge into the event's `meta` without clobbering the form's own keys (characterCount, durationSeconds, width/height, model, …). Downstream the event becomes `:Geo` and joins `TRACK` (§3.3, §6.1) — no schema change; `geoOf()` already reads both meta spellings for any type.
4. **Library items and earlier voice memos** keep the time, place and trip of the picture or recording, and no position is requested. The toggle and the zone filter apply to that place. A voice memo that was neither sent nor discarded waits on the phone, and the next visit to the Audio screen offers it.

### 4.11 Trip marker places

`trip_pause`, `trip_resume` and `trip_end` carry the phone's position when the app can get one, so Flink runs the stay before a pause or an end up to the marker (§11) and the page places the marker by its own position. Every position a marker carries has ≤ 100 m horizontal accuracy, so a vaguer fix in hand counts as none. Decisions in `CaptureLocationPolicy`, composition in `TripLifecycle`:

| At the tap | Place on the marker |
|---|---|
| Freshest fix in hand ≤ 60 s old | That fix, no radio wake |
| Tracking camped, or streaming while `CLLocationUpdate.stationary` | The freshest fix, whatever its age |
| Otherwise: tracking off, a resume, an older fix while moving | A one-shot, waited for up to 15 s and kept only at ≤ 100 m horizontal accuracy |
| Inside a drop zone (§4.6) | None; the marker still sends |

1. **Saved at the tap:** the marker keeps the tap's time, and its place is attached once known. Automatic sends leave it alone meanwhile, and leave a `trip_summary` alone until it goes out just before its `trip_end`. "Send all" sends them at once without a place, and a place found later is not attached to a marker that an upload has tried. The hold lives in memory, so after a relaunch the marker goes out without a place.
2. **No screen waits:** the lookup and the send run under `beginBackgroundTask`. The End sheet starts the one-shot as it opens when the marker would need one.
3. **Limits:** the server stores a marker's position as a `:Geo` on the track and never filters by accuracy, so a vague fix would draw a spike in the route and end the stay it was meant to extend. 100 m admits a typical Wi-Fi fix and rejects a cell-tower fix. The limit covers the fix in hand as well as the one-shot, because a one-shot's fix of any accuracy, the End sheet's included, becomes the fix in hand (`LocationService.latest`). 15 s gives CoreLocation's own search time to end. Content captures (§4.10) keep their 5 s limit, because a screen waits for them, and take a fix of any accuracy.
4. **Time:** `meta.timestamp` is the fix's own time, hours older than `createdAt` for a held fix and up to 15 s newer for a one-shot.
5. **One request at a time:** `LocationService` serves one one-shot, and a newer request supersedes a pending one. A capture with Include Location or "I'm staying here" that asks meanwhile takes the slot, and the marker goes without a place. "I'm staying here" asks again when a marker or the End sheet takes the slot from it, so a lodging zone (§4.6) is still created; when no fix comes, an alert says so.

### 4.12 Apple Watch workouts

Two switches in Settings, both off by default, import what an Apple Watch records during a trip: **Import Apple Watch workouts** adds each workout as a `workout` event, and **Include routes** adds its GPS route as `location_stream` fixes. Composition in `WorkoutImporter`; decisions in pure types (`WorkoutImportPlan`, `WorkoutEnvelope`, `WorkoutIdentity`, `WorkoutRoutePlan`, `WorkoutRouteBacklog`); HealthKit behind the `WorkoutSource` protocol.

1. **Reading:** read access to workouts, and to workout routes once routes are on; no other Health data. An anchored query returns what Health gained since the last read, among workouts that started after the import's start: the active trip's start when the switch went on, else that moment. Turned back on during the trip it was turned off in, by the owner or because Health could not be read, the import keeps its start and leaves out the workouts recorded in full or in part while it was off, which stay on the phone with their routes; a workout that ended before the switch went off still joins the trip when the watch syncs it later. The anchor is saved after the events. An import runs when the app becomes active, on "Import now", and when an observer query reports a new workout; with background delivery that wakes the app once the phone is unlocked. The query starts in `didFinishLaunching` at every launch, before tracking (§4.3) and anything that waits, so that it runs when HealthKit reports the workout it launched the app for. The observer's completion handler runs once the new workouts are stored, before anything is asked of the server and also while an earlier import still reads routes, and the routes and the upload go on under background time, because HealthKit stops waking an app that misses three completions.
2. **Which workouts:** a workout saved by an Apple Watch (`sourceRevision.productType` starting with `Watch`) joins the trip its start falls in: the active trip from its start, paused or not, else the past trip whose span holds the start. A trip marked deleted (§4.1) takes no workout. Other workouts are not stored, so nothing about them leaves the phone.
3. **The event:**

   | Field | Value |
   |---|---|
   | `eventId` | `uuidFromSha256("wos.workout.v1:<HealthKit UUID>")` |
   | `createdAt` | The workout's start |
   | `tzOffsetMin` | From the workout's time zone (`HKMetadataKeyTimeZone`), else the phone's |
   | `text` | Kind, active minutes and distance, such as "Ride · 55 min · 18.4 km" |
   | `meta` | `activityType`, `durationMin`, `distanceM` when known, `endedAt`, `indoor` when known, `source: "apple_watch"` |

   No coordinates, no device block, no health metrics. `activityType` is one of `walk`, `run`, `hike`, `ride`, `swim`, `paddle`, `row`, `sail`, `surf`, `ski`, `snowboard`, `skate`, `climb`, `golf`, `yoga`, `strength`, and `other` (labelled "Workout") for the remaining HealthKit activity types. The event is edited, moved and deleted like a note (§4.1). An import leaves a workout that is on the phone as it is, so an edit made there or on the website stays.
4. **Routes:** the watch saves a route shortly after its workout, so each outdoor workout imported while routes are on is listed in a backlog, and each import with routes on looks for the routes still to come. The first look more than 24 h after the listing is a route's last. A route whose own read fails waits like one not saved yet and the reads go on; Health locked or out of reach ends an import's reads, and the routes left wait for the next one. The routes switch shows once the workout switch is on, so the import that turns the workout switch on lists its outdoor workouts with routes off too. Turning either switch off empties the backlog. While privacy zones may be missing on the phone (§4.6), no route is read and none is given up, also past the 24 h; the section in Settings says why, and the first import after the zones are back reads them. Before an import reads routes, it asks `GET /v1/events/{eventId}` (§5.6) about their workouts, once each and four at a time, except one never sent, and asks no more after four questions without an answer. A workout deleted on the website, by itself or with its trip, drops its route, and so does one that left the phone before the server received it (404). Without an answer the route waits as it does for the zones. A route is read once. A point becomes a fix when:
   - the trip at the point's time is the workout's trip and was not paused then, by the trip's record of its pauses or by its `trip_pause` and `trip_resume` markers on the phone, which hold the pauses that ended before trip records kept them. Before such markers leave the phone, the ended pauses they mark join the trip's record; a pause marker without a resume marker is the pause in progress, which the record holds already;
   - its position is valid and the zone filter at import time would keep a phone fix there (§4.6 layer a), so a decoy zone drops it until the server has had the zone for two minutes;
   - the phone took no fix of its own within 60 s of it, so two tracks do not interleave. A fix that has left the phone, whatever removed it, counts as well: the phone keeps the stretches such fixes cover, split wherever two of them are more than 2 min apart, so a route does not redraw a stretch the owner deleted;
   - it lies ≥ 50 m from the point kept before it; a route keeps at most 300 points, spread evenly.

   Each fix has the id `uuidFromSha256("wos.workout.v1:<uuid>:fix:<epoch ms>")`, the stream session `uuidFromSha256("wos.workout.v1:<uuid>:route")`, the point's time as `createdAt`, the `LocationService.metadata` keys plus `source`, no device block, and the workout's trip. Fixes go out 20 to a request, after everything else that waits (§4.4), and reach the graph through the splice path (§6.2). "Delete everywhere" on the phone, and deleting a workout that was never sent, drop its route at once, also offline and while the route is being read. A workout only removed from the phone (§4.1) keeps its route if the server has received it, because the published page still shows it. A route already read stays when its workout is deleted; the owner deletes its session in the Outbox. A trip the server has deleted drops the routes still to come to it. While the deletion of a trip waits on the phone, the routes still to come to it are neither read nor given up, because the trip can come back (§4.1).
5. **Failures:** without any access to Health (no entitlement, restricted, never asked) both switches turn off and Settings shows the reason; the workout import notes when it went off, as it does when the owner turns it off. On a device without Health data the workout switch is disabled, with the reason beneath it. A refusal on the Health sheet looks like an empty Health store, reported as "No workouts found". Health cannot be read while the phone is locked, and the next import reads from the same anchor.
6. **Limits:** a build without the workout import kept no record of the fixes it removed, so a route can fill the stretches they left, nor of the pauses whose markers it removed, so a route can fill those pauses. A workout read while the deletion of its trip waits stays out of the trip, also if the trip comes back. Flink drops an event older than one it has already processed (§11), so stays and live statistics leave such route points out.

---

## 5. WB-2 — Event bus + ingest (CDK, Kafka, Lambdas)

*The "tonight" block: once deployed, point the phone's Settings at it and drain the SF outbox.*

### 5.1 CDK stacks

| Stack | Contents | Notes |
|---|---|---|
| `WosDnsStack` | Route 53 hosted zone (delegated subdomain) + ACM certificate (once `domainReady`) | permanent |
| `WosCoreStack` | S3 archive+assets buckets, DynamoDB ledger/inbox/zones, SSM params, secrets | permanent |
| `WosBusStack` | Kafka wiring (per D-2 mode): secrets, ESM configs, DLT | permanent |
| `WosApiStack` | HTTP API with a 30-day access log + produce/uploads/consume/zones/trips λ | permanent. Cross-stack note: TripsFn invokes `WosWebStack.publisherFn`, sweeps the blog bucket's `trips/<id>/*`, and invalidates the distribution — an acyclic Api → Web dependency (Web never depends on Api; `bin/` constructs Web before Api) |
| `WosGraphStack` | graph-writer λ + graph connection secret. `graphMode=aura` (default): **no VPC at all**. `graphMode=neptune`: VPC (2 AZ), Neptune Serverless 1–4 NCU IAM-auth, S3+DDB gateway endpoints | **permanent — always-on (tenet 3)** |
| `WosMcpStack` | MCP λ + Function URL — no VPC in the default `aura` mode; joins the graph VPC only when `graphMode=neptune` | permanent |
| `WosBotStack` | responder λ | permanent, ~zero idle |
| `WosWebStack` | blog bucket + CloudFront, live-publisher + publisher λ, one-minute EventBridge schedule for the live-publisher's pending rebuilds, alarms on rebuilds that keep failing and on a publish that Lambda gives up on | permanent |
| `WosFlinkStack` | MSF application (JAR from artifacts bucket) | app **started only while a trip is live** (§11) |
| `WosCiStack` | GitHub OIDC provider + deploy role (trust-scoped to repo/branch) | permanent |
| `WosObservabilityStack` | CloudWatch dashboard `wos-overview` + saved Logs Insights query `WosTrace` (§16.6) | permanent. Constructed last: it reads the function, log group and alarm names the other stacks export, and no stack reads from it |

**Graph provider is decision D-3 (§16.2). Default: Neo4j AuraDB Professional**, provisioned in AWS us-east-1 via the marketplace listing (full Cypher, storage/IO/backup/transfer bundled into the GB price, no VPC needed, credentials in Secrets Manager). CI and local integration tests run against an ephemeral **Neo4j testcontainer** — no separate instance to provision. `graphMode=neptune` stays fully specced for an all-inside-AWS deployment; if chosen it must be Serverless, never `db.t4g.medium` (T-family instances can't use the DFE statistics that make openCypher perform). No NAT gateways in either mode. Tagging + budgets per §16.6.

### 5.2 Decision D-2 — which Kafka

| Option | ~Cost | Verdict |
|---|---|---|
| **Confluent Cloud Basic** (default) | usage-based, no base fee — expect low single-digit $/mo at this volume (verify current pricing) | Real Kafka API + optional Schema Registry, zero ops, 10-min signup. Finite retention on cheap tiers → the S3 archiver is why that's fine. |
| **Self-managed KRaft, single node** (`kafkaMode=selfhost`) | t4g.small EC2 + 20 GB EBS ≈ $15/mo | **Maximum upskilling** — you run the broker, configs, upgrades. Downtime is survivable by design: the phone's Outbox is the durability buffer and retries until the broker returns. Do this the week you want to learn broker ops, not the night before a trip. |
| MSK Serverless | $0.75/cluster-hour ≈ **$547/mo base** before data | Documented trap for personal scale. No. |
| MSK Provisioned | minimum 3 brokers ≈ $460/mo | No. |

CDK context flag `kafkaMode: confluent | selfhost` selects wiring; both use Lambda **event source mappings** (self-managed-Kafka type; Confluent auth = BASIC_AUTH secret with the API key/secret). Implement `confluent` first. **Status:** only `confluent` is implemented — `kafkaMode=selfhost` remains specced-but-unbuilt and throws "not implemented yet" at synth (`infra/lib/config.ts`).

### 5.3 Topics

| Topic | Key | Partitions | Producers → Consumers (group) |
|---|---|---|---|
| `wos.events.v1` | `tripId ?? deviceId` | 6 | produce λ, replay, responder → `wos-archiver`, `wos-graph-writer`, Flink |
| `wos.derived.v1` | `tripId` | 3 | Flink → `wos-graph-writer` |
| `wos.bot.jobs.v1` | `tripId` | 3 | graph-writer → `wos-responder` |
| `wos.graphed.v1` | unchanged from the source record | 6 | graph-writer (every `wos.events.v1` and `wos.derived.v1` record, once stored, unchanged plus a `wos-source-topic` header; a `trip_delete` before its batch is written, and an edit or delete also when that write fails) → `wos-live-publisher-graphed` |
| `wos.events.dlt` | – | 1 | ESM failure destinations → manual triage |

Messages are the §3.2 envelope as JSON (attachments never ride the bus — S3 keys do). Producer config: idempotent, `acks=all` (**teaching note #2:** this is the exactly-once-ish producer story — dedupe on retry at the broker; consumers still must be idempotent because delivery is at-least-once). Retention on `wos.events.v1`: 7–30 days per tier — irrelevant to durability because of the archiver. Schema Registry + Avro is a stretch goal (§14).

Record headers (constants in `services/shared/src/kafka.ts`): `wos-request-id`, the API Gateway request id of the `/v1/produce` call that accepted the event, which the graph-writer carries onto `wos.graphed.v1` and `wos.bot.jobs.v1`; `wos-replay` on records from `just replay` (§6.3); `wos-source-topic` on `wos.graphed.v1`. Consumers log each record's event id, request id and replay mark (§16.6).

### 5.4 `POST /v1/produce`
1. Bearer check (constant-time hash compare vs SSM `/wos/tokens`; roles owner|friend — only owner produces).
2. Parse multipart; zod-validate (`services/shared/schema.ts`); apply §3.2 back-compat synthesis; assign ULID `seq`.
3. If attachment: store it at `assets/{eventId}/attachment.<ext>`; set `meta.s3Key`, `meta.mime`, `meta.bytes`.
   - **File part** (≤ 4 MB, else `413`): put the bytes.
   - **`attachment.uploadKey`**: the key must be `uploads/{eventId}/attachment.<ext>` (else `400`, with no S3 call). A file already at the final key is used as it is and any staged copy is deleted, so a retry after the copy ends as the first attempt would have, and a still-valid link cannot replace an attachment. Otherwise `HeadObject` the upload, re-check its size and type against the §5.4a list (`413`/`415`), copy it to the final key, delete the staged copy. Neither key present → `409 {code:"upload_missing"}` before the ledger put.
4. Ledger conditional put (`attribute_not_exists`) — duplicate → `202 {duplicate:true}`, stop.
5. Produce envelope to `wos.events.v1` (key per §5.3, `acks=all`).
6. `202`. Batch mode → `{accepted, duplicates}`: every check of steps 2 and 3 runs for the whole batch before the first write, so a refused batch leaves no ledger row, moves no file and sends nothing. The first refused envelope decides the answer, and an envelope may build on one ahead of it (an edit of a note in the same batch). A batch carries no file parts, and an item may carry `attachment.uploadKey`. p50 < 400 ms excl. upload.

### 5.4a `POST /v1/uploads` — links for attachments over 4 MB
Owner only; served by its own λ (`UploadsFn`), whose one right in the bucket is `s3:PutObject` on `uploads/*`, which bounds what a link can do. `{eventId, contentType, bytes}` → `200 {uploadKey, url, method:"PUT", headers, expiresAt}`: a presigned S3 PUT link for `uploads/{eventId}/attachment.<ext>` in the assets bucket, valid one hour and signed for that exact length and content type, so S3 refuses any other body. The client sends `headers` verbatim on the PUT. The route keeps no state: asking again returns a new link for the same key.

| Content type | Cap |
|---|---|
| `image/jpeg`, `image/png`, `image/heic` | 50 MB (the publisher and the responder decode a whole photo in memory) |
| `video/mp4`, `video/quicktime`, `video/x-m4v`, `audio/mp4`, `audio/m4a`, `audio/x-m4a`, `application/octet-stream` | 250 MB (the copy in §5.4 step 3 has to finish inside the 29 s request) |

Refusals: `400` malformed request, `413` over the cap, `415` type outside the list. A lifecycle rule deletes whatever stays under `uploads/` for 7 days; nothing under `assets/` expires.

### 5.5 Consumers (thin ESM handlers)
- **archiver:** envelope → `events/{yyyy}/{mm}/{dd}/{eventId}/event.json`. Idempotent by key overwrite.
- **graph-writer:** §6.2. Per-partition sequential delivery = per-trip ordering (**teaching note #3:** one consumer invocation per partition at a time — this is where partition-count = max parallelism becomes visceral).
- **live-publisher:** §9.3. Reads `wos.graphed.v1` only, so it renders events the graph already holds. A one-minute EventBridge schedule is its second trigger and rebuilds the pages left pending by its debounce, or by a build from the archive while the graph did not answer. Two kinds of record can arrive before the graph has them. Both skip the debounce, and the ledger holds what they change, so the pages follow them while the graph is unreachable too:
  - a `trip_delete`, which the graph-writer forwards before it writes the batch: the trip's page leaves the bucket and the CDN, by the trip's tombstone alone
  - an `event_edit` or `event_delete` of a batch that the graph-writer could not write: the page is rebuilt with the ledger's edits and deletes, from the archive when the graph does not answer, and the files of a deleted event leave the bucket and the CDN
All consumers: idempotency check first (ledger status / content hash) — write the duplicate-delivery test before the handler (§15). Failures → retry → `wos.events.dlt` + CloudWatch alarm on DLT depth and consumer lag (`OffsetLag`).

### 5.6 `GET /v1/consume`, `PUT /v1/privacy-zones`, and the trips surface
Consume: `?cursor=<ulid>&limit=50` → inbox table query → `{items, nextCursor}`; TTL 30 d; owner only. A reply that was deleted since, by itself or with its question or trip, is left out, and `nextCursor` moves past it. Zones: owner PUTs full zone list → DDB `zones`; GET returns it for client sync.

**Trips (owner-only, one TripsFn — docs/PUBLISH_TRIGGER_PLAN.md + docs/UNPUBLISH_PLAN.md, implemented 2026-07-06):**
- `GET /v1/trips` — every trip whose `TRIP#<id>/STATE` row has `startedAt` and no `deletedAt`, newest start first: `{trips:[{tripId, name, startedAt, endedAt, status, withheld, holdReleasedAt}]}`. `withheld` is `withheldReason` from `services/shared` (§9.3): `hidden`, `held` or null. No other field of the row goes out. `readTripStates` in `services/shared` reads the rows with a paginated, projected `Scan`, the one the MCP server uses (§7.3), which reads the whole table, so its cost grows with the table; services/api/README.md has the figures and the fix, a sparse index keyed on `sk` and `startedAt`. The homepage's owner list reads it (§9.4).
- `GET /v1/trips/{tripId}` — the same object for one trip, from a consistent read of its STATE row: unknown or without `startedAt` → 404, deleted by `trip_delete` → `410 {error:"this trip was deleted"}`. The app reads it to learn of a release, a new name or a deletion (§4.1, §4.7), and the website before it publishes a trip for the owner (§9.4).
- `GET /v1/events/{eventId}` — one event's current text, time and place: `{eventId, tripId, type, text, createdAt, place, edited, deleted}` and no other field. Each of `text`, `createdAt` and `place` (`{lat, lon}`, or null for an event without one) is the newest edit's when the event has one (`RevisionStore`, §3.2). Otherwise `createdAt` is the receipt's, and the text and place are those of the archived envelope, read with `GetObject` at the receipt's `s3EventKey`; TripsFn reads `events/*` of the archive bucket and nothing else there. `edited` says whether the text comes from an edit. A deleted event answers `deleted: true`, `text: null` and `place: null`. Unknown event → 404, an event the archiver has not stored yet → `409 {error:"not archived yet"}`, or the answer without `place` when its text was edited and its place was not, an event of a deleted trip → 410. The homepage's stray editor reads it (§9.4), because the atlas keeps a 200-character excerpt of a stray's text (§9.7), and so does the app's event screen (§4.1), because the event may have been changed on the website. The app's workout import asks it before it reads a route (§4.12): a deleted workout, a 410, and a 404 about a workout that has left the phone each drop the route.
- `POST /v1/trips/{tripId}/publish` — validate the trip via ledger `TRIP#<id>/STATE` (unknown → 404; deleted by `trip_delete`, §3.2 → `410 {error:"this trip was deleted"}` with no invoke), clear `visibility` back to `visible` (publish doubles as **un-hide**), release a hold (§9.3) by stamping `holdReleasedAt`, stamp a 30 s per-trip cooldown (`publishTriggeredAt`; a re-tap inside it is `202 {debounced:true}` with no second invoke — **unless the trip is hidden or held**: the cooldown debounces redundant renders only, and re-publishing a hidden trip always clears the flag and invokes, or a publish→unpublish→re-publish sequence inside the window would strand the trip hidden while reporting "publishing"), then async-invoke the final-pass publisher λ (`InvocationType: Event`) with `{tripId}` → `202 {tripId, status:"publishing"}`. 202-only feedback by design.
- `DELETE /v1/trips/{tripId}` — **takedown**: set `visibility:"hidden"` (+`hiddenAt`) on the STATE overlay, empty `trips/<id>/*` from the blog bucket (paginated list + batch delete), drop the trip's entry from the friend-facing `trips/index.json` and from `atlas/data.json` (both live outside the swept prefix, and the stale copies expire within their 30 s TTL; each write is conditional on the ETag it read, with three attempts, §9.7), and issue **one** CloudFront invalidation with the single wildcard path `/trips/<id>/*` → `202`. Idempotency keys off a separate `takedownCompletedAt` stamp written only after the sweep + index edit + invalidation all succeed — the `visibility` flag alone flips first and proves nothing about the bucket or CDN, so a DELETE that failed mid-way retries the whole sweep, while a provably-completed repeat stays quiet (no re-delete, no invalidation storm; residuals resurrected by an in-flight publish are found by the always-run list and re-swept). A hidden trip's files answer `403`, as missing files do — no tombstone page. **DELETE is a web-visibility verb, not a trip-lifecycle verb:** hiding a live trip pulls the page only — no `trip_end` is emitted and capture continues to the bus/archive/graph. Hidden trips stay archived and re-publishable; visibility semantics in §9.3. `DELETE` works on a deleted trip as on a hidden one.

### 5.6a `GET`/`POST /v1/live` — live-mode control plane
The phone's remote on/off switch for the MSF Flink job (§11.2), so live mode no longer needs a laptop + AWS CLI. Owner only, and the one route that is control plane, not data plane: it never touches Kafka/S3/graph. `GET` → `{status, running, billing}` (raw MSF `ApplicationStatus`). `POST {desired:"on"|"off"}` starts/stops the KDA app the same way `just live-up`/`live-down` do (restore-from-latest-snapshot on start, graceful savepoint on stop) and returns `202` with the transitional status — the client polls `GET` until it settles (MSF start/stop take minutes, past the API GW sync limit). Idempotent (a double-tap won't double-provision), `409` on a transitional state, owner-token gated, and the `live` λ's IAM is scoped to exactly the one application ARN with only start/stop/describe/list-snapshots. **WYSIWYG: no auto-off** — on stays on until an explicit `off`.

### 5.7 Ledger (DynamoDB single table, on-demand)
`EV#<eventId>/META`: status (`received→archived/graphed→failed`), s3Key, type, tripId, createdAt, located (whether the event came with coordinates), receivedAt, seq; `createdAt` and `located` describe the event as captured, which edits leave alone; the graph-writer fills in `located` on a row from before the API recorded it, before an edit first changes the event's place. `REV#<tripId>/<eventId>`: the merged edits and deletes of one event (§3.2), with one stamp for each of text, time and place, and with a delete the event's capture time (`fixT`, null when it came without coordinates). `TRIP#<tripId>/STATE`: name, startedAt, endedAt, lastEventId/At, lastGeoEventId/At, counts, status live|archived, `publishWhileLive` (only ever `false`, from `trip_start`), `holdReleasedAt` (§9.3), and `deletedAt` once a `trip_delete` arrived (§3.2). GSI1 tripId/seq.

### 5.8 Acceptance
- [ ] Clean-account deploy; `/v1/health` returns build info; Confluent topics visible
- [ ] Real v0.1.0 payload (golden fixture) ingests; duplicate POST → `duplicate:true`, one Kafka record (idempotent producer verified via offsets)
- [ ] Archiver lands event.json for every produced envelope; 5 MB file part → 413 with actionable message
- [ ] A file over 4 MB, PUT through a `/v1/uploads` link and named by its event, lands at `assets/{eventId}/attachment.<ext>` with `meta.s3Key` set, and nothing stays under `uploads/`
- [ ] Kill graph-writer ESM for 10 min mid-drain → no loss, lag drains on re-enable (Outbox→bus→consumer resilience demonstrated)
- [ ] Phone drains the SF outbox (~170 events), zero stuck rows
- [ ] `GET /v1/events/{eventId}` answers the owner the whole text, the time and the place of an archived event, those of the newest edits once it has some, and `403` to a friend token

---

## 6. WB-3 — Knowledge graph (graph DB + graph-writer)

### 6.1 Schema

```mermaid
graph LR
  T[Trip] -->|INCLUDES| E[Event]
  T -->|COVERS| D[Day]
  T -->|FIRST| E
  E -->|"NEXT {dtSec}"| E2[Event]
  E -->|ON| D
  D -->|NEXT| D2[Day]
  G["Event:…:Geo"] -->|"TRACK {dtSec, meters}"| G2["Event:…:Geo"]
  E -->|"AT {dtSec}"| G
  R["Event:Reply"] -->|REPLIES_TO| E
```

- `:Trip {tripId, name, startedAt, endedAt, summary, tz, status}` · `:Day {date, tz}` bucketed in **trip-local time** (`createdAt + tzOffsetMin`; fallback trip tz, else UTC).
- Event nodes per the §3.3 taxonomy, properties `{eventId, seq, type, createdAt, t, tzOffsetMin, text, s3Key, mime, lat, lon, alt, hAcc, streamSessionId}`; a `:Stay` adds `durationMin` (rounded) and `endT` (epoch ms of its exact end); a `:Workout` adds `activityType` and `durationMin`; an `:Audio` or `:Video` adds `transcript`; a `:Reply` adds `replyTo`, its question's eventId, and in interview mode (§8.1) `gapStart` and `gapEnd`. `tzOffsetMin` is the event's own offset, which files an event moved to a new time under its local day; a new place alone leaves the day as it is. An `event_edit` (§3.2) can replace `createdAt` and `t`, and set or remove `lat`/`lon` with the `:Geo` label; a place set this way has no `alt` or `hAcc`.
- Edges: `INCLUDES`, `ON`, `COVERS`, `FIRST`; temporal `NEXT` between consecutive Events `{dtSec}`; spatial `TRACK` between consecutive `:Geo` nodes `{dtSec, meters}` (haversine, writer-computed); `AT` from each non-Geo event to the nearest-in-time Geo within 15 min; `REPLIES_TO`. `AT` vs `TRACK` is decided by the `:Geo` label alone: a self-located content event (an **Include Location** capture, §4.10, or a geotagged import) carries its own fix, so it joins `TRACK` instead of anchoring via `AT`.
- Device metadata never enters the graph (S3 only) — it can't leak through MCP or the blog.

### 6.2 Writer algorithm — append fast path + **splice**

Per message: load envelope → read `TRIP#` state → one openCypher transaction → update state → if `@bot`, produce to `wos.bot.jobs.v1` → mark `graphed`. Consecutive location fixes can share the transaction. After the batch, every record handled (duplicates and `live_stats.v1` included) is forwarded unchanged to `wos.graphed.v1`. If a record fails, the ones before it are forwarded, and so is every `event_edit` and `event_delete` that was not written, because the publishers read those from the ledger (§9.2); then the batch is retried. Each retry forwards them again, and so does the one that writes the batch, for an identical rebuild of the page. A `trip_delete` is forwarded before the batch touches the graph, after its tombstone is written to the ledger again unless the `trip_delete` is already graphed, and is left out of the forward after the batch; a retried batch forwards it again, and the live-publisher's takedown repeats without effect (§9.3).

- **Fast path** (`createdAt ≥ trip.lastEventAt`, the live-capture common case): chain from the ledger's `lastEventId` / `lastGeoEventId` pointers, and delete an edge that leads from there past the new event, which a kept graph has when an event arrived after a replay that ended part way. No graph reads. The last event itself, sent again, takes the splice path: after a move or a delete the pointers come from the graph, and on a replay into a kept graph they can name an event that is still to be sent and linked. So does an event with coordinates that is before the last located one, which is later than the last event when `just replay --reset` cleared the pointers while a late event was being stored.
- **Runs of fixes:** new location fixes that follow each other in a batch share one transaction when each is on the fast path once the one before it is stored, or when all of them are late and lie in one gap, between the same two stored events. They belong to one trip and have no stored edit or delete. The trip's state moves along in memory and is written once after the commit, then the count, then each fix's `graphed` mark, so graph and ledger end as after one transaction per fix. A phone on a drive sends fixes faster than a distant graph commits them one at a time, and after a stretch without signal it sends hundreds at once.
- **Round trips:** the statements of a transaction leave without waiting for each other's answers, and for a new event only the splice needs an answer, its neighbors, before it writes. With BEGIN and COMMIT an appended event and a whole run on the fast path take three round trips to the graph, a spliced event and a whole run in a gap four.
- **Splice path** (retro import into an existing trip, backdated gap-fill notes, stragglers from batched uploads — including self-located content events (§4.10), which are `TRACK` members like any `:Geo`): find temporal neighbors —
  `pred = MATCH (t)-[:INCLUDES]->(a:Event) WHERE a.t < $t OR (a.t = $t AND a.seq < $seq) RETURN a ORDER BY a.t DESC, a.seq DESC LIMIT 1` (succ symmetric). Delete every `NEXT` out of `pred` and into `succ` (in an intact chain, the edge between them; on a replay into a kept graph, also one the fast path drew between the ends of a gap), and those the event itself already has (on such a replay, one can pass over an event that arrived since); wire `pred→new→succ` with recomputed `dtSec`. Repeat among `:Geo` nodes for `TRACK` with recomputed `meters` on both new edges. Same transaction handles `AT` re-anchoring for non-Geo inserts. A run in a gap reads the neighbors of its first fix, which all of its fixes share, and wires `pred→fixes→succ` in the order of `(t, seq)`.
- **First event:** `FIRST` follows the ledger's `firstEventId` on both paths. An event earlier than that one takes the edge over, and so does the next event of a trip without pointers. After `just replay --reset` has cleared the pointers, a kept graph still has the edge to the old first event: it goes, and comes back when that event is sent again.
- **Moves:** an `event_edit` with a new time or place unlinks its target from `NEXT`, `TRACK`, `FIRST`, its day and its `AT` anchors, sets the new values, and links it again by the splice path, in one transaction; the trip's pointers are then recomputed from the graph. The events on either side of the target by time are linked to each other, as after a delete. Every run unlinks and links again, so a redelivery or a crash between the graph and the ledger write ends in the same graph. An event that arrives after its edit is written with the edited values, and one whose node is already in the graph (a replay into a kept graph) is moved first.
- Type specials: `trip_start` → Trip + FIRST; `trip_end` → endedAt + status archived; `trip_summary` → summary; `bot_reply` → `replyTo` on the node, and `REPLIES_TO` when the question is already stored, also for an untripped reply; a delete of the question finds its replies by `replyTo`, `REPLIES_TO` or the reply id derived from the question's (`botReplyIdFor`) and removes each before the question by the same steps, a reply whose question has a delete is not written, and a reply reads its question's revision again after its write, because the API records a delete before it sends it and an untripped reply and its question have different Kafka keys; `stay` (from `wos.derived.v1`) → `:Event:Stay:Geo:Derived` with `endT` (epoch ms of `meta.end`), INCLUDES/ON only (not spliced into TRACK — a stay spans it); a stay around the capture time of a deleted event with coordinates is dropped, and a delete applied later removes it; `trip_delete` → records the tombstone, removes the trip's events, days and stays and then the `:Trip` node in transactions of at most 1,000 nodes, and clears the trip's chain pointers in the ledger. Any later event of a deleted trip is marked graphed without a graph write. Stays arrive on `wos.derived.v1`, beside the trip's events, so a stay that commits while its trip is being deleted reads the tombstone again after its commit and removes itself and what is left of the trip; a stay that finds the tombstone before its write runs the same removal, for an earlier delivery of it that stopped part way.

**Dialect notes for Claude Code:** abstract both providers behind one client in `services/shared/graph.ts`. With `graphMode=aura` (default), use the official `neo4j-driver`; the writer runs the statements of a write in one `session.executeWrite` and gets full Cypher. With `graphMode=neptune`, each statement is a request of its own that commits alone, and openCypher is a compliance subset — no APOC, limited functions; HTTPS endpoint `https://<cluster>:8182/opencypher`, params via the `parameters` field, SigV4-signed under IAM auth — so keep queries inside the common subset. Either way, write the integration test in hour one against a real Cypher engine — a **Neo4j testcontainer** by default (set `WOS_GRAPH_URI` to point at an external instance instead), using tripId prefix `test-` + teardown.

### 6.3 Replay
`tools/replay.ts [--trip --since --reset --dry-run]`: stream `events/**/event.json` from S3 in seq order, re-produce to `wos.events.v1` with header `wos-replay: true`; `--reset` clears the chain pointers of the trip in `--trip`, or of every trip in the ledger, before it reads the archive, and the `graphed` status of the events it sends after that, so the writer reprocesses them. With `--since`, the pointers stay. A run that stops part way has to be run again. The graph remains a disposable projection even though it's now always-on — replay is the disaster-recovery and reprocess-after-schema-change tool. Before it sends anything, replay writes the tombstone of every archived `trip_delete` to the ledger, also outside `--trip` and `--since`; it sends the `trip_delete` events in scope and leaves out the other events of deleted trips, so a deleted trip stays deleted with the graph or the ledger lost.

### 6.4 Canonical queries (`docs/queries.md`, mirrored as MCP examples)

```cypher
-- The track of a trip, in order (index-friendly)
MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(g:Geo)
RETURN g.lat, g.lon, g.createdAt ORDER BY g.t, g.seq;

-- Walk the track with cumulative distance (chain form)
MATCH (t:Trip {tripId:$tripId})-[:FIRST]->(:Event)
MATCH p = (g0:Geo)-[:TRACK*..500]->(gn:Geo) WHERE (t)-[:INCLUDES]->(g0)
RETURN gn, reduce(m=0.0, r IN relationships(p) | m + r.meters) AS metersSoFar;

-- Where was I when I captured event X?
MATCH (e:Event {eventId:$id})-[:AT]->(g:Geo) RETURN g;

-- Geotagged photos from any era near a point (retro import payoff)
MATCH (p:Photo:Geo) WHERE abs(p.lat-$lat) < 0.005 AND abs(p.lon-$lon) < 0.005
RETURN p.text, p.createdAt ORDER BY p.t, p.seq;

-- Dwells of a trip, longest first
MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(s:Stay)
RETURN s.lat, s.lon, s.durationMin ORDER BY s.durationMin DESC;
```

### 6.5 Acceptance
- [ ] SF outbox → trip visible with correct per-label counts; TRACK distances sane
- [ ] Mid-stream photo has `AT` to the temporally nearest Geo; late-evening PDT event lands on the local Day
- [ ] **Splice property test passes** (§15): N events inserted in random order ≡ chains of the sorted order
- [ ] `replay --reset` rebuild ≡ original node/edge counts

---

## 7. WB-4 — MCP server (always-on)

### 7.1 Deployment & auth
`@modelcontextprotocol/sdk` (TS), streamable HTTP, stateless, one λ behind a Function URL — verify current SDK server patterns at https://docs.claude.com/en/docs_site_map.md before building. Auth: **the MCP is public by default** (`mcpPublic=true`, an explicit owner decision, July 2026 — trip data is published on purpose, and reads are already scrubbed per §7.3); tokenless requests are served at the `public` tier. Friend tokens (`Authorization: Bearer <friend-token>`, minted by `tools/mint-token.ts`; `?token=` accepted for header-less clients) mark a **trusted tier** for future features, not a requirement. Every tier gets seven tools and both resources (§7.2); `query_graph` answers the owner token only, because a query can compute values the §7.3 scrub does not recognize. Friend connect instructions in README: `claude mcp add --transport http wandering-os <url> --header "Authorization: Bearer …"`. **Read-only enforced twice.** `graphMode=aura` (default): every MCP query runs inside `session.executeRead` — a read transaction the server itself rejects write clauses in — plus an app-layer denylist (`CREATE|MERGE|DELETE|SET|REMOVE|CALL|LOAD`) for friendly errors. (Full RBAC users are a Business Critical tier feature, so the read transaction is the enforcement primitive on Pro.) `graphMode=neptune`: λ IAM role has only `neptune-db:connect` + `neptune-db:ReadDataViaQuery` (writes die at the engine), plus the same denylist. Inject `LIMIT 200` when absent; 10 s timeout.

### 7.2 Tools & resources

| Tool | Signature → Returns |
|---|---|
| `list_trips` | – → trips with name, dates, counts, km, status (live!) |
| `get_trip` | `{tripId}` → metadata + summary + per-label stats + days |
| `get_route` | `{tripId, maxPoints=500}` → GeoJSON LineString, evenly thinned to `maxPoints` with its first and last point |
| `get_timeline` | `{tripId, types?, cursor?, limit=50}` → events with coords, ordered by `t`, `seq` (none sorts last) and `eventId`, and a cursor with these keys for the next page |
| `get_stays` | `{tripId}` → dwells with duration + nearby event counts |
| `get_event` | `{eventId}` → full event + 15-min presigned attachment URL |
| `where_at` | `{iso_time}` → nearest Geo + 5 nearest-in-time events |
| `query_graph` | `{cypher, params?}` → read-only openCypher escape hatch; owner token only |

Resources: `graph://schema` (§6.1 + §3.3 as LLM-consumable markdown: labels, properties, edge directions, the `ORDER BY t, seq` idiom, three worked queries; the owner's copy adds notes for `query_graph`) and `graph://stats` (node and edge counts by label and type; for friends and anonymous callers, without the trips and the untripped events withheld from them). **Prompts (this is the non-AI-forward-friend bridge):** ship the top eight from §12 as MCP prompt templates so they appear as slash-commands in clients; they use only the seven tools every tier has.

### 7.3 Privacy scrubbing
Every tool output: device metadata absent (never graphed); coordinates in a privacy zone set to null or moved to the decoy, with altitude and accuracy set to null, and a row that still holds a coordinate pair inside a zone dropped — including inside `query_graph` results; **hidden trips filtered** (the §5.6 takedown overlay, read from the ledger — never a graph property, so `just replay` can't resurrect them): `list_trips` and `query_graph` rows referencing a hidden tripId, alone or inside a key built from it such as a Day's `<tripId>#<date>`, drop at the scrub choke point, trip-scoped tools answer byte-identically to an unknown tripId, `get_event` treats a hidden trip's events as missing, and `where_at` excludes them in-query. **Held trips** (§9.3) go through the same filter for friend tokens and anonymous callers, and so does a trip whose `trip_start` is not stored yet, because that event can hold it; the owner token sees both. **Deleted trips** (`trip_delete`, §3.2) go through it on every tier, the owner's included, within ~60 s of the tombstone; the graph-writer then removes them from the graph. Friends and anonymous callers see only the trips whose `TRIP#<id>/STATE` row the ledger scan shows as visible, so a trip the scan has no row for is withheld from them on every tool, and a server built for them, or for no role, without that list withholds every trip. Because `query_graph` callers control the projection (a row of `t.name` carries no tripId to key on), it additionally fingerprints the hidden subgraph's identifying **values** (trip/event/geo/stay properties minus low-entropy keys, a `live` status, and covered days' properties; numbers only under `t`/`endT`/`lat`/`lon`), read before and after the caller's query, and drops any row carrying one — errs private, fails closed, and `rowCount` counts returned rows so a dropped row leaves no count gap. One ledger scan finds hidden, held, deleted and visible trips and the deleted events; it is cached ~60 s like zones and fails closed. Presigned URLs: 15-min TTL, asset objects only.

**Deleted events.** An event whose `event_delete` (§3.2) is in the ledger is absent from every tool on every tier, the owner's included, within ~60 s of the API's 202, also while the graph still holds it: for the seconds until the graph-writer applies the delete, or until the replay that follows a paused AuraDB (§16.7). For each ledger scan the server looks up in the graph, in one or two queries, the nodes the graph-writer will remove: the event, unless its type cannot be deleted, the bot replies to it, and the stays around its capture time, which the ledger holds. A failed lookup fails the call. Until the graph-writer has removed the nodes:

- The tools leave them out in their queries, so timeline pages are full and `where_at` ranks what remains. `get_event` answers as for an unknown id before it signs a link.
- `list_trips` and `get_trip` take counts, distance, days and summary from the events that remain. `graph://stats` counts the nodes.
- An event that borrowed its place from a deleted fix has no place.
- `query_graph` drops rows that carry one of the nodes' stored values, by the fingerprint used for hidden trips, less the values events have in common (`streamSessionId`, `activityType`, and a reply's `replyTo` and gap times).

**Events outside every trip.** Friends and anonymous callers get what the homepage shows of them (§9.7): the strays, each with its type, time, scrubbed place, a ≤ 200-char excerpt of its text, and its photo, which `get_event` links as it was uploaded and the homepage shows re-encoded at 1600 px. For any other untripped event, such as a `location` or an `llm_exchange`, `get_event` answers as for an unknown id. `where_at` ranks the strays with the events of the visible trips and takes the nearest Geo from the visible trips alone, and `graph://stats` counts the strays alone, under `:Event` and the label of their type: with `:Geo` among them, the count would tell how many places a zone hides. The owner token gets every event whole. The publisher and the MCP server share one definition of a stray, `services/shared/src/strays.ts`, so a type added to `PUBLISHED_EVENT_TYPES` shows on both surfaces.

**What the value match lets through.** It compares stored values, so these reach the owner token's `query_graph` from a hidden trip, and from a deleted trip or event until the graph-writer has removed it from the graph:

- Values a query computes from stored ones, at whatever precision or form it keeps: `toString(g.lat)` gives a position exactly and `round(g.lat, 4)` to about 10 m, `g.t + 1` and `substring(g.createdAt, 0, 19)` give times, and `toUpper(t.name)` and `split(e.text, ' ')` give the trip's name and a note's words.
- Stored numbers other than `t`, `endT`, `lat` and `lon` (`alt`, `hAcc`, `durationMin`), low-entropy values (`tz`, `type`) and edge properties (`TRACK.meters`, `dtSec`).
- The `date` and `key` of a day whose only events were deleted. The days of a hidden or deleted trip are compared.
- Aggregates such as `count()`, and the owner's `graph://stats`, which counts every trip.

A query that computes values, on purpose or because the client rounds coordinates for display, reads a withheld trip's track, times, name and text, so `query_graph` answers the owner token only. Friends and anonymous callers get the seven tools, which drop withheld trips by tripId in the query or at the scrub, and a `graph://stats` that leaves withheld trips out.

### 7.4 Acceptance
- [ ] From a second machine with a friend token, Claude answers "Where was Mike Tuesday afternoon and what did he see?" correctly
- [ ] `query_graph` CREATE → app error; the λ's IAM role also rejected at Neptune
- [ ] `tools/list` lists seven tools without a token and with a friend token, and eight with the owner token
- [ ] A friend's `graph://stats` leaves out a held trip's nodes and edges; the owner's counts include them
- [ ] An untripped `location` is in no friend's `where_at`, `get_event` or `graph://stats`; an untripped note reads there as it does on the homepage
- [ ] A photo deleted while the graph is unreachable: after the resume and before a replay, no tool on any tier returns it, and `get_event` signs no link to its file
- [ ] Integration test: no output ever contains `battery`, `idfv`, or a zone-interior coordinate

---

## 8. WB-5 — Bot responder

### 8.1 Flow
Consume `wos.bot.jobs.v1` →
1. Assemble context: trip header + last 20 events compact-rendered (`[13:26 photo] "Tiny shop with a long line…" @ 37.762,-122.435`) + the asking event.
2. Photo asks: fetch from S3, downscale ≤ 1568 px, attach as an image block — `@bot what do you think of this?` must *see* it.
3. `@anthropic-ai/sdk` 1.x (API version `2026-10-21`), signed in as the λ's IAM role through workload identity federation: STS `GetWebIdentityToken` issues a JWT for the role, and Anthropic exchanges it under a federation rule for a short-lived access token. `model: env.WOS_MODEL ?? "claude-sonnet-5"`, `max_tokens: 600`, `thinking: {type: "disabled"}` — Sonnet 5 runs adaptive thinking by default and thinking tokens count toward `max_tokens`, so a 600-token cap without the explicit disable can yield zero visible text (empty reply → retry → burned daily-cap slot); keep the explicit disable even though it's a no-op on pre-5 models. Provider behind a 20-line interface (Bedrock swappable). Verify current model IDs via https://docs.claude.com/en/docs_site_map.md.
4. System prompt (starter): *"You are the traveling companion riding along in Mike's field-logging app. You see his recent trail of captures. Reply to his latest message in 2–5 sentences: concrete, curious, grounded ONLY in the provided events and image. Never invent facts about the location. No headers, no bullets."*
5. Emit the reply as a `bot_reply` **through `/v1/produce`** (internal owner token, `meta.replyTo`) + inbox item.

**Interview mode:** on `@bot interview`, instead of a normal reply: query the trip for gaps (temporal Δ > 90 min, or TRACK jump > 2 km with no content events), pick the largest, and ask one concrete question about it in the Inbox reply ("You went quiet between the ferry photo at 11:04 and the ramen note at 13:40 — where did those two and a half hours go?"), including the gap timestamps so an owner-mode insert (§9.4) drops the answer in the right place. Repeat invocations walk down the gap list. (Auto-inserting conversational answers as backdated notes = P2.)

### 8.2 Guards & cost
Trigger only via graph-writer; never on `bot_reply`; a question deleted before its turn, by itself or with its trip, gets no reply; 30 replies/day, counted in the inbox table; context ≤ ~4k tokens. Each λ container confirms its Anthropic sign-in with a free `models.list` before it reserves a reply, and again after a job fails on the sign-in, so a refused check fails the batch without spending the cap. A token renewal refused during a model call spends that job's slot, and its retries go through the check first. Fractions of a cent per ask at Sonnet pricing; `claude-haiku-4-5-20251001` via env if it ever matters.

### 8.3 Acceptance
- [ ] Photo + `@bot` caption → reply referencing visible image content < 60 s; `REPLIES_TO` edge exists; replies never cascade
- [ ] `@bot interview` on the SF trip surfaces a real gap with timestamps
- [ ] Anthropic outage → job retries → DLT; nothing else stalls

---

## 9. WB-6 — Viewer + live publishing

*Flight-friendly: `tools/fixtures.ts` emits fake trips' `data.json` + `live.json` (200-fix SF walks, 15 content events, committed photos and one voice note with its recording and transcript at trip-relative paths; a short `sf-video` trip, left out of the footer's trip list, holds a video and its poster) and the files the hand-written fixture atlas names, so the frontend builds fully offline.*

### 9.1 Stack
Vite + React + TS in `web/`; **MapLibre GL JS** with the OpenFreeMap `liberty` style (`https://tiles.openfreemap.org/styles/liberty` — no key; style URL config-swappable, OSM raster fallback). The map pane ships visible zoom buttons (`NavigationControl`, compass shown, pitch visualization off) and a small basemap switcher over the keyless OpenFreeMap-hosted styles (liberty · bright · positron · dark · fiord) plus the OSM raster fallback; the choice persists in `localStorage["wos.mapStyle"]`, with an explicit `?style=` / `VITE_MAP_STYLE` override winning over it. The liberty style's `building-3d` fill-extrusion layer is removed on every `style.load` (so the fix survives style swaps) — flat rooftops read better on the dark page. Hosted from `WosWebStack` at `/trips/<slug>/`. CloudFront sends a Content-Security-Policy, HSTS (one year), `nosniff` and `Referrer-Policy: strict-origin-when-cross-origin` with every page and trip file, from one response headers policy whose values live in `web/src/securityHeaders.ts`: scripts and styles from the site only, fetches to the site, the API and the two tile hosts only, no framing. `vite preview` sends the same headers, and the Playwright suite fails a test on any violation. Claude Code: apply the frontend-design skill — dark, editorial, map-forward; not a component-library default.

### 9.2 Publisher (final pass) — `just publish --trip <id>` or the phone
Pull from the graph (AuraDB by default, D-3; S3+ledger fallback so publishing never *requires* it); route = TRACK Geos → GeoJSON simplified ≤ 2,000 pts, **zones scrubbed**; assets re-encoded with sharp (docker bundling; jimp fallback flag) — **EXIF fully stripped by re-encode** (iPhone JPEGs embed GPS + serials), 1600 px web + 320 px thumb; voice notes and videos copied into a clean `assets/<eventId>.m4a` or `assets/<eventId>.mp4` by `mediabunny` (pinned exactly; a voice note keeps its AAC track and a video its H.264 picture and AAC sound, with no tags or timed metadata tracks, zeroed header dates, every output checked against an MP4 box allowlist; a video's cover art is re-encoded like a photo into `assets/<eventId>.jpg` and `.thumb.jpg` as its poster; a file that is missing, over 100 MB, unreadable, in another codec such as HEVC, or holds a named track publishes the event without it, and the warning `media publish failed — event publishes without its file` names the event and the reason; a refusal, every case but a missing file, is recorded on the original in the assets bucket as the object tag `wos-media-refused` with the `MEDIA_PIPELINE_VERSION` as its value, so later publishes read the tags in place of the file and log `media refused earlier` at info level until the version is raised, the tags are deleted, or a multipart re-send of the event replaces the object; a file attached through an upload link stays attached, tag included); emit `data.json`:

**Phone trigger (implemented 2026-07-06):** the owner-mode toolbar's **Re-publish** button POSTs `/v1/trips/{tripId}/publish` (§5.6) and the TripsFn async-invokes this same publisher λ — one `publishTrip` core, two triggers (CLI + phone). The in-app Blog tab is the published page (§4.7), so the button works from the phone with zero Swift. `publishTrip` reads the §5.6 visibility overlay **first** — and re-reads it after the minutes-long build, right before the first web write, and once more after the last one: a hidden or held (§9.3) trip publishes nothing — it deletes any residual `trips/<id>/*` objects and drops the trip from `trips/index.json` instead, so a stray publish re-hides rather than re-exposes, and an unpublish landing while a publish is in flight wins instead of being overwritten.

```json
{ "trip":   {"id","name","startedAt","endedAt","tzOffsetMin":-420,"summary","status",
             "stats":{"km":31.4,"days":4,"events":183}},
  "route":  {"type":"LineString","coordinates":[[lon,lat],…]},
  "stays":  [{"coords":[lon,lat],"start","end","durationMin"}],
  "events": [{"id","type":"photo","t","text","coords":[lon,lat],
              "asset":{"src","thumb","w","h"},"replyTo":null}, …,
             {"id","type":"audio","t","text","coords":[lon,lat],"coordsFrom":"route","asset":null,"replyTo":null,
              "media":{"kind":"audio","src","durationSec"},"transcript"}, …,
             {"id","type":"video","t","text","coords":[lon,lat],
              "asset":{"src","thumb","w","h"},"replyTo":null,
              "media":{"kind":"video","src","durationSec","w","h"}}] }
```

`asset.src`, `asset.thumb` and `media.src` are paths relative to the trip's directory (`assets/<eventId>.jpg`, `assets/<eventId>.m4a`, `assets/<eventId>.mp4`). The viewer resolves them against that directory as it fetches `data.json` (`web/src/lib/media.ts`), so a photo or a recording loads at `/trips/<id>/` and at `/?trip=trips/<id>`. For a video, `media` is `{"kind":"video","src","durationSec","w","h"}` (`w` and `h` are the display size) and `asset` is the poster, or `null` for a video without cover art or with cover art that cannot be decoded.

`media` and `transcript` are written only when the event has them, so files published before stay valid. The caption of a voice note or video is `text`; `transcript` is the transcript the app made of the recording (graph property `transcript`, from `meta.transcript`).

`coordsFrom: "route"` marks `coords` that an event without coordinates of its own borrows from its `AT` Geo, or in the archive fallback from the nearest fix, so that owner mode offers Remove place only for a place the event has (§9.4). It is written only then: an own place, a missing one and files published before carry no mark. The zone scrub treats a borrowed place like any other: the mask target keeps the mark, and a dropped place loses it, so the mark does not show what the scrub did. It does show that the event has no place of its own, as the phone sends it with Include Location off and inside a drop zone (§4.10, §4.11). In a drop zone the borrowed fix is the nearest one outside it, so the viewer uses the mark in owner mode alone.

`trip.tzOffsetMin` is the trip's UTC offset in minutes as its `trip_start` recorded it (null when unknown), for a client that shows times in the trip's local time. `events` = content events (note/photo/audio/video/workout/bot_reply/markers, where markers now include `trip_pause`/`trip_resume`); raw Geo ticks, sensor, bluetooth excluded; **`video` publishes** (decision, 2026-12-22): a clip appears on its trip at the trip's next publish, and among the homepage strays when it has no trip; every content event gets coords from itself or its `AT` Geo, and times and coords follow any edit (§3.2). **`llm_exchange` is deliberately excluded** (decision, JULY4 report S7): notes to the on-device LLM are internal deliberation, owner-context only — adding a type to the whitelist retroactively exposes it on every republish, so treat additions as privacy decisions.

**Edits and deletes come from the ledger.** The graph can be behind the ledger: the graph-writer may be working through a backlog, or the database may be paused. Both publishers therefore apply the trip's `REV#` rows (§5.7) to the trip they loaded, from the graph or from the archive. An event has its newest text, time and place, and a deleted event is gone, with the bot replies to it and the stays around it (§3.2). Flink's stays are not archived, so a trip loaded from the archive keeps the others that its page shows. The order of the events, the route, its length and the borrowed places follow from the new times and places by the rules of §6.1, so the page is the one the trip would have had if its events had been captured that way. The rows are read again after the build, and a change starts it over with the trip read again. When they still change during the fifth build, the publish fails and the page stays as it was.

**A build that made files is followed by another.** Encoding photos and cleaning recordings can take minutes, and the trip goes on meanwhile: without a second build, a note written in those minutes would be missing from a final pass until the next publish. The files exist by then, so the second build is quick. A build that found every file stands, because each read of the trip costs a scan of the archive while the graph is down.

Every publish (both cadences — the final pass here and the live path in §9.3) also **emits the trip's atlas entry**: `publishTrip` upserts `atlas/data.json` (§9.7) right beside `trips/index.json`, summarizing the trip from the *already-scrubbed* `data.json` content it just produced (route decimated to ≤ 100 pts, bbox, event/photo counts) — never from pre-scrub snapshots. Trips hidden via the ledger visibility overlay (docs/UNPUBLISH_PLAN.md) leave the atlas on their next publish, and a held trip (§9.3) gets no entry until it ends or is released.

### 9.3 Live mode
A trip is **live** from `trip_start` until `trip_end`. The **live-publisher** ESM consumer reads `wos.graphed.v1`, debounces (45 s) and regenerates `data.json` + `live.json {status, lastEventAt, headEventId, stats}` (stats merged from Flink's `live_stats.v1` records while Flink runs — km so far, current pace). A batch that arrives inside the debounce window marks the trip pending on its ledger marker `TRIP#<id>/PUBLISH`, and a one-minute EventBridge schedule rebuilds the page once the window has passed, so a change is published within about 1 min 45 s with no further event. CloudFront TTLs: `live.json` no-cache, `data.json` 30 s, `atlas/data.json` 30 s (it deliberately matches the existing `*/data.json` behavior — no extra CloudFront rule), assets immutable.

**Pending rebuilds.** Lambda commits the offsets of a skipped batch, so the mark is the only record that the page is behind.

- **Mark.** A skip sets `pendingSince` on the marker, with `gsi1pk = PUBLISH#PENDING` and `gsi1sk = <pk>`. A marker carries these index keys only while it is pending, so one query on the ledger index `gsi1` returns every pending page.
- **Tick.** The schedule invokes the live-publisher with the constant input `{"wos":"flush-pending"}`. The tick queries the index, and with nothing pending it ends after that one query, without a graph connection. For each pending page whose window has passed it claims the marker by setting `retryAt`, rebuilds through the same code as a Kafka batch, and writes the marker, without the pending fields when the page is current. A batch that brings nothing for the homepage does the same for the homepage.
- **Two writers.** A tick and a batch can rebuild one page at the same time, and the one that loaded its data first can write last. Every marker write raises a `rev` counter, and a rebuild records its page as current only if `rev` is unchanged since it read the marker. A lost write leaves the page pending, and a tick that loses its write also gives up its claim, so the next tick after the window rebuilds the page. A batch that loses its write shortens a tick's claim to the function's timeout, within which a tick that is still at work ends.
- **Failures.** A rebuild that throws keeps its claim, and ticks skip the page until `retryAt`. The claim lasts as long as the page has been pending, between 1 min and 6 h, and at least as long as the invocation can still run, so a page that cannot be rebuilt is attempted at doubling intervals and then every 6 h. A Kafka batch with events for the page ignores `retryAt`.
- **Graph outage.** When the graph does not answer, the page is built from the archive (§9.2), which can lack events that the graph has. One marker write records the page as built, so events debounce as usual, and as pending and `fromArchive`, so a tick builds it again. A tick keeps its claim on such a page, as after a failure, so the attempts move apart in the same way. A batch that the debounce skips ends the claim, and the next tick after the window rebuilds the page. A page is current when the archive is the only source, and when the graph answers that it has no such trip.
- **Events the graph-writer gave up.** The graph-writer retries a batch for about ten minutes, and after a longer outage the graph lacks events until a replay. A tick that rebuilds a `fromArchive` page therefore reads both sources and applies the ledger's edits and deletes to each. The page comes from the graph when that has every event of the archive, and otherwise from the archive. It is then current, unless the archive lacks events of the graph in turn. The marker keeps the trip end that an archived page shows, so a trip whose `trip_end` was given up stays `archived`. A batch with events for the page reads the graph alone, which spares a scan of the archive for every rebuild of a live trip, so its page lacks these events until the replay.
- **Final pass.** It has no marker, so a page that it builds during an outage stays as it is until the publish is repeated by hand. After an outage in which events were given up, a replay takes the place of that publish: it brings them into the graph and rebuilds the page.
- **Duplicates.** A tick delivered twice finds the page rebuilt or claimed. The rule's target and the function's asynchronous invocations have 0 retries, because the next tick does the same work.

**Edits and deletes.** An `event_edit` or `event_delete` rebuilds its page without the debounce. The graph-writer forwards it once the graph has it, and also when the write of its batch fails (§6.2), so the page follows it while the graph is paused or unreachable: the rebuild then loads the trip from the archive and applies the ledger's edits and deletes (§9.2).

- **Files.** The rebuild deletes a deleted event's photo, voice note or video from the bucket. One invalidation of `/trips/<id>/assets/<eventId>*`, or of `/atlas/assets/<eventId>*` for an event outside a trip, then clears it from the CDN, which caches it for a year. The final pass deletes the files too and sends no invalidation, so the address answers until the live-publisher has handled the `event_delete`.
- **Repeats.** Each retry of a failed batch forwards its edits and deletes again. The rebuild writes the same page, and CloudFront answers the invalidation with the first one, because the caller reference `delete-<eventId>` is unchanged.

**Visibility semantics (takedown overlay, implemented 2026-07-06):** every trip carries `visibility: visible|hidden` on its ledger `TRIP#<id>/STATE` row (absent = visible; survives `just replay` — it is an overlay like privacy zones, never an event). Both publishers check it three times: at entry, after the slow build immediately before the first web write, and after the last write, so a takedown issued during an in-flight publish is never overwritten. A hidden trip regenerates nothing, its residual `trips/<id>/*` objects are swept, and it leaves `trips/index.json` — replayed/duplicate Kafka batches stay no-ops. Hiding a **live** trip hides the page only: the live-publisher keeps consuming (debounce marker stays fresh), capture continues, and no `trip_end` is emitted — un-hide via the publish endpoint brings the page straight back. A trip deleted by `trip_delete` (§3.2) is withheld with the reason `deleted` whatever its `visibility` says, because `withheldReason` reads `deletedAt` first. The live-publisher handles the `trip_delete` without the debounce: the guard takes the page down and drops the trip from `trips/index.json` and `atlas/data.json`, then one invalidation of `/trips/<id>/*` with the caller reference `trip-delete-<tripId>` clears the CDN, which caches the trip's photos, voice notes and videos for a year. The graph-writer forwards a `trip_delete` before it writes its batch (§6.2), and the guard reads only the tombstone in the ledger, so the page comes down while the graph is unreachable too. Each retry of a failed batch forwards the `trip_delete` again; the repeated takedown finds nothing to remove and sends the same invalidation request, which CloudFront answers with the first invalidation because the caller reference is unchanged.

**Publish while live.** An App Settings switch, on by default and read when a trip starts: a change applies to the next trip. A trip started with the switch off sends `meta.publishWhileLive: false` on its `trip_start` and is **held**: its `TRIP#<id>/STATE` row has `publishWhileLive = false`, no `endedAt` and no `holdReleasedAt`. `holdsPage` and `isHeld` in `services/shared` hold the rule, and `withheldReason` combines it with `visibility` and `deletedAt` for every reader.

- **Flag.** The produce function stores it before `trip_start` reaches Kafka. The graph-writer stores it too, so `just replay` rebuilds it from the archive.
- **While held.** Both publishers report the trip as withheld with reason `held`: no `data.json`, `live.json` or photos, no `trips/index.json` entry and no trip entry in `atlas/data.json`. The live-publisher keeps consuming and keeps its marker current. The MCP server answers friend tokens and anonymous callers as if the trip did not exist, `graph://stats` included (§7.3). The owner token sees it.
- **Trip end.** The produce function stores `endedAt` before `trip_end` reaches Kafka, so the `trip_end` batch publishes the whole trip as `archived`, photos included. A trip that never ends stays held.
- **Release.** `POST /v1/trips/{tripId}/publish` stamps `holdReleasedAt` and runs the final-pass publisher. The trip then publishes live like any other. A held trip's own page shows the load error, which offers the owner **Re-publish** (§9.4) and so releases the hold. `holdReleasedAt` lives only in the ledger, like `visibility`; `just replay --reset` keeps both.
- **First page.** The live-publisher builds no page for a trip until its `trip_start` is stored (`startedAt` on STATE), because that event can hold the trip. Until then it skips the trip's batches and logs `waiting for trip_start`, except a batch with a `trip_delete`, and the MCP server withholds the trip from friend tokens and anonymous callers. `just publish --atlas` leaves the trip out too, unless the final pass has published it and `trips/index.json` lists it. `tripStartStored` in `services/shared` holds the rule.

Viewer behavior: fetch `live.json` on load → if live, poll 30 s and adopt what each poll holds: events, route, stays and the trip header; **"● LIVE · following"** pill with `activeIndex` tracking the head. Scrubbing/arrowing back **detaches** — you're time-traveling — and a **"◉ Jump to live"** chip returns to the head. Playing a voice note or video, or opening an owner dialog from a card (§9.4), detaches too (the reducer's `hold` action), so a new event never replaces the card that is playing or being edited. Staleness is storytelling: when `now − lastEventAt > 15 min`, show *"Last heard from Mike 2h 14m ago"* (off-grid suspense, not an error). Archived trips: no polling, pure time-travel; after an owner change (§9.4) the page fetches `data.json` on the refetch schedule.

### 9.4 Owner mode (gap-fill, edits and deletes)
Gear icon → paste owner token (kept in browser storage on his own site). Unlocks **"+ insert here"** affordances between adjacent slideshow cards → note composer POSTs to `/v1/produce` with `createdAt` = midpoint of the neighbors and `meta.recalledAt = now` → splice (§6.2) puts it in place; live-publisher refreshes the page within a minute or two. Because the in-app Blog tab is the same page (§4.7), gap-fill works from the phone with zero extra Swift.

**Edits and deletes.** Each card also offers the edit and delete buttons its type allows: Edit note, Edit caption, Edit text, Edit summary, Rename trip on the `trip_start` card, and Delete with the type's noun. `web/src/lib/ownerRules.ts` holds the rules and mirrors `canEditText`, `canMove`, `canClearPlace` and `canDelete` in `services/shared/src/revisions.ts`, and the app's `EventRevisions.swift` mirrors `canEditText` and `canDelete`; a unit test compares the web copy with the shared one. Edit opens a form, Delete a confirmation that names the event by its first words and time, and says so when the page shows the bot's reply to it, which goes too. The edit form offers Delete as well, asking in a second dialog over it. Each sends one `event_edit` or `event_delete` to `/v1/produce` (§3.2) that names the event in `meta.targetEventId`. A retry after a failure sends the same `eventId`, which the API answers as a duplicate.

**Time and place.** The edit form of a type that `canMove` allows on a page (note, photo, voice note, video, workout) also has a Time field and a Place section, and one Save sends one `event_edit` with the fields that changed: `meta.newCreatedAt`, `meta.place`, and `text: null` when the text stays. The Time field shows and reads the clock at `trip.tzOffsetMin` (§9.2), labelled "Trip time (UTC−07:00)", with the reader's own time beneath when it differs; a page without the offset uses the browser's zone and says so. It refuses a time before the trip's start, after its end or in the future, as the API does. The iPhone's picker, in the Blog tab too, sets whole minutes; an event moved with it keeps its own seconds, as in the app. The Place section is a small second map with a pin fixed at its center, latitude and longitude fields, and **Remove place**, which sends `place: null`. One finger on that map and the plain mouse wheel scroll the form, since the map lies between the fields and Save on a phone; two fingers or a mouse drag pan it, a tap or click picks a spot, and a zoom or a pinch keeps the place. Remove place shows for a place of the event's own. An event without one shows at the route's point nearest its time, marked `coordsFrom` in `data.json` (§9.2), and the section says that it follows the route. A page published before the mark shows Remove place for such an event too, which then stays where it was. The publisher passes every place through the privacy-zone scrub, so a pick inside a mask zone shows as the zone's decoy and one inside a drop zone as no place, and the status line then says that a privacy zone may cover the spot, or a newer edit replaced it. A moved event takes its new position in the list and stays selected.

**The page shows a change at once.** The viewer keeps the last `data.json` it fetched and the owner's accepted changes, and draws the changes over the file from the `202` on, an inserted note and a new time or place included. A deleted question to `@bot` takes its reply off the page with it (§3.2). After a change it fetches `data.json` at 5, 12, 25, 40, 60, 90, 120, 150 and 180 s; each fetch drops the changes the file shows, and a status line under the card says when the public page is up to date. A change the file has not shown after 3 minutes leaves the page. It is done when the file has another text, time or place than when the change was sent, as a newer edit made on the phone then replaced it. The status line counts the others until a later fetch shows them, and points to Re-publish, which applies every edit and delete the API holds. The overlay is the owner's view only: readers see a change once the publisher has written it and CloudFront's 30 s copy of `data.json` has expired.

**Dialogs are drawn in the page.** The Blog tab's `WKWebView` has no UI delegate, so it answers `window.alert`, `confirm` and `prompt` without showing them, and a confirm returns Cancel. Owner mode asks through in-page dialogs (Unpublish, Delete, Delete trip and Publish now confirm that way, and the edit form is one), the site calls no native dialog, and the Playwright suite fails on one. A confirmation can open with its confirm button under the pointer, so that button ignores a press that starts in the first half second, and an ignored press starts the half second again: no double-click, double-tap or run of taps on the button that asks confirms. A stretch in which the page is too busy to answer counts as 50 ms at most, so a press that waited for the page is ignored too. An Enter or Space held down counts as one press, which starts when the key goes down. A request can take 35 s on a weak connection, so a dialog can be closed while its request runs, with Escape or with **Close** in the place of Cancel. The request goes on, also when the owner then leaves or reloads the page. While the page stays open, it says what is running and how it went: in the status line under the card for an event; in the gear panel for a trip, or in that status line and with a mark on the gear while the panel is closed; in the trip's row of the homepage's list; on the error screen of a hidden trip; or, for a stray, under the "Stray captures" heading and next to its buttons. The button of an event then shows the same dialog again, with what was typed and any failure, so a second press sends nothing and a retry sends the same event. The buttons of a trip take no press until the answer is in. What lies behind an open dialog is `inert`: the arrows above the iPhone's keyboard, which move focus without a key press, stay in the dialog, and a screen reader reads the dialog alone. Dialogs fit the part of the page that the phone keyboard and the app's tab bar leave visible, and the field in use stays in view when the keyboard opens. Their buttons, like the card's owner buttons, are at least 44 px high on a phone.

**Deleting a trip.** The gear's admin row offers **Delete trip…** for a trip that has ended. A live trip, and one held until it ends, gets a line saying to end it on the phone first, because the phone goes on capturing into a live trip. The confirmation names the trip and says that its page, its homepage entry and its MCP answers go, that the archive keeps its events, and that this cannot be undone; its button reads "Delete trip". Confirming sends one `trip_delete` (§3.2) through `/v1/produce`, built once, so a retry after a failure reaches the API as a duplicate, also from a gear panel closed and opened again. After the `202` the row says the trip is deleted and its page goes within a minute, with a link to the homepage, and the gear panel keeps saying so while the page is open. The trip's page behind the panel stays readable, loses its owner buttons and fetches `data.json` no more. A `401` or `403` names the owner token, and the dialog stays open for another try.

**Publishing a trip that friends do not see asks first.** Re-publish in the homepage's list and on a hidden trip's page opens a confirmation; its button reads "Publish now", and Cancel sends nothing. For a trip held until it ends (§9.3) the question says that publishing shows it while it is live and that the hold cannot be put back; for the others, whether the trip shows while it is live. The list asks for an ended trip too, since the second tap of a double-tap on Cancel can land on the Re-publish of a row beneath. The gear of a trip's page asks `GET /v1/trips/{tripId}` at each tap, because the trip can have been hidden or deleted on another device since the page loaded. It publishes a trip that friends see now, and asks first for any other trip and when no answer comes within 5 s; after an Unpublish there it asks without the check. A `410` replaces its buttons with a line that the trip was deleted, and the page behind stays to read, as after a delete.

**A hidden trip comes back from its own page.** After Unpublish the trip's files leave the bucket, so its page shows the load error; during a trip that is the page the Blog tab opens (`/?trip=trips/<id>`). On a `trips/<id>` path the error screen carries the owner gear, and with a token stored it offers **Re-publish** for that trip, without Unpublish. It asks `GET /v1/trips/{tripId}` (§5.6) about the trip, and the question before Re-publish follows the answer; while the answer is out or after it failed, the question says "It will show on the site at once, even if it is still live." A trip that has ended gets **Delete trip…**. After a delete the screen says so in place of Re-publish and stops loading the trip, and a load that was still out does not bring it back. When the API answers that the trip was deleted before (`410`), the screen says that and links to the homepage in place of Re-publish. A deleted trip's screen does not suggest a reload. After the `202` the page loads `data.json` again 10 times over two minutes (`web/src/lib/republish.ts`): the publisher runs after the API answers and writes `data.json` once the trip's photos are in place, and CloudFront keeps the error for a missing file for 10 s at most. The trip renders in place as soon as a load succeeds, or once an open question and its request are done. When two minutes pass without the trip it says so and offers **Try again**, which restarts the wait without another publish (a photo-heavy trip can still be publishing, and Lambda retries a failed publisher run); Re-publish stays to send it again. A visitor sees the same error for a hidden trip as for one that never existed (no tombstone page, §5.6). Fixture paths keep the plain error.

**The homepage lists the trips friends do not see.** The homepage carries the owner gear too. With a token stored and an API base it asks `GET /v1/trips` (§5.6) and lists each hidden or held trip under the map, between the map and the side panel on a phone: its name, linked to `/?trip=trips/<id>`, its dates, "Hidden" or "Held until it ends", **Re-publish**, which asks first as above, and **Delete…** for a hidden trip that has ended. Trips can share a name, so the confirmations give the dates too, and the dates of a one-day trip include its hours. A deleted trip leaves the list at once, and later answers that still list it do not bring it back. After the `202` the row says the trip is being published, and the list asks again 30 s later, when the trip has left it; it also asks every 30 s while the atlas polls a live trip. An answer that arrives while a confirmation is open or its request runs shows after that. A trip that leaves because friends now see it is named in a status line under the heading, and focus in its row moves to the heading. A failed first request or an empty first list shows nothing; a list that empties later says no trip is hidden or held; a `401` or `403` shows the API's refusal. A visitor's homepage sends the API nothing, and the list is never in the published files (`web/src/components/OwnerTripList.tsx`).

**Strays on the homepage.** With a token stored and an API base, each stray in the "Stray captures" list and in its map popup gets the edit and delete buttons a trip page gives its type (`web/src/components/StrayOwner.tsx`). Edit first asks `GET /v1/events/{eventId}` (§5.6) and starts from the whole text it answers: the atlas keeps a 200-character excerpt, and saving the excerpt would cut the text. While the request is out the button reads "Loading…"; when it fails, or the stray is already deleted, the editor stays closed and the row says why. A text that arrives after the owner has opened another dialog, or is typing elsewhere, opens no editor. Delete confirms in the page, naming the stray by its first words and time, or by its type when it has no text. Each sends an `event_edit` or `event_delete` with `tripId: null`. The row, the popup and the map marker show an accepted change at once, and a deleted stray leaves the list and the map. A deleted question to `@bot` takes its reply along (§3.2), by the reply's `replyTo` in the atlas (§9.7). The live-publisher rebuilds the strays for an edit or a delete without the debounce (§9.3), but the homepage reads the atlas again only while a trip is live and for 3 minutes after an edit or a delete whose answer was lost, so the change stays on the page until an atlas the page reads shows it. While it polls, the homepage drops a change that no atlas has shown after 3 minutes, as a trip page does, and says under the "Stray captures" heading how many changes the atlas lacks, until it shows them or a newer edit in their place.

### 9.5 Brushing & linking

```
┌────────────────────────────┬──────────────────────────┐
│  MAP — route polyline,     │  ‹  Event 12 / 34  ›     │
│  colored event markers,    │  photo / note / audio /  │
│  translucent stay circles, │  bot card · caption ·    │
│  active marker ring+pulse  │  time                    │
├────────────────────────────┴──────────────────────────┤
│ ●──●───●─●────●──●───●──●── timeline scrubber ── LIVE │
└────────────────────────────────────────────────────────┘
```

**One source of truth: `activeIndex`.** Writers: card nav (‹›, ←/→, Home/End, swipe), marker clicks, scrubber drag/click (snap to nearest), `hashchange` (`#e=<eventId>` deep links), live-follow. Effects: card transition; marker ring-pulse; `easeTo` **preserving zoom, only when the marker leaves the viewport** (no seasick panning); scrubber cursor; `history.replaceState` hash; adjacent-image preload.

```tsx
// web/src/useBrushLink.ts (illustrative core)
export function useBrushLink(events: Ev[], map: maplibregl.Map | null) {
  const [active, setActive] = useState(0);
  useEffect(() => {
    const e = events[active]; if (!e || !map) return;
    if (e.coords && !map.getBounds().contains(e.coords))
      map.easeTo({ center: e.coords, duration: 450 });
    history.replaceState(null, '', `#e=${e.id}`);
  }, [active]);
  return { active, setActive };
}
```

Timeline (redesigned 2026-07, owner-approved): a **dot rail** — one SVG circle per content event, colored by type, at **equal index spacing** with an enforced minimum gap (time-proportional spacing deliberately relaxed: readers care about before-vs-after and flip events like slides, so ticks that bunch into untappable clusters lose to evenly spaced dots). When the rail outgrows the row it pans horizontally — the active dot auto-centers with a smooth transform, wheel/trackpad scroll pans, and pointer drag keeps the original snap-to-nearest scrub semantics over the new positions. True time is preserved beneath by a slim **context strip** (≈16 px): the translucent stay bands and faint density micro-ticks, time-proportional as before, plus a subtle viewport-window indicator marking where the visible dots sit in the trip span, the active event's true-time cursor, and the edge t0/t1 labels. Below the rail, two **LCD readouts** (seven-segment-flavored; ui-monospace stack, no new fonts or deps): the active event's absolute capture time (`HH:MM:SS`) and elapsed-since-trip-start (`T+HH:MM:SS`, clamped at T+00:00:00). Pure rail/pan/format logic lives in `web/src/lib/timeline.ts` (TDD-mandatory). **The five-writer model above is unchanged** — the scrubber remains exactly one of the five `activeIndex` writers, keyboard-complete via `role="slider"`. This is the scrubbable map+timeline that has been the point of Wandering OS since day one; budget polish here. Colors (markers/dots/card accents): photo `#4A90D9`, note `#E8A33D`, audio `#9B6DD6`, video `#B8C94A`, bot `#6BCB77`, markers start/end `#3EB8A5`/`#E05C5C`; route neutral warm gray 80%. Header: name, dates, stats, summary as intro. Responsive: side-by-side ≥ 900 px, else map-top (45vh). A11y: keyboard-complete, captions as alt text, players labeled with the note's caption, transcripts as text. Comments = P2 (§14); reserve a card-footer slot.

**Voice notes and videos on the card.** An event with `media` (§9.2) plays on the card with the browser's own controls: `<audio preload="metadata">` for a voice note; `<video playsInline>` for a video, `preload="none"` behind its poster or, without one, `preload="metadata"` with `#t=0.001` so the first frame shows, its `width`/`height` from `media` so the layout does not jump. The type badge shows the length, and the transcript sits under the player as ordinary text. An event without `media`, or with a malformed one, has no player: a voice note shows its caption and any transcript, and a video its poster and caption. Inside a player the keys belong to the player: ←/→/Home/End do not move the card while focus is in an `<audio>` or `<video>`, a swipe that starts on the player does not change the card, and playing on a live trip detaches (§9.3).

### 9.6 Acceptance
- [ ] Against fixtures: all five `activeIndex` writers stay in perfect sync, zero drift
- [ ] Live fixture: follow → scrub back → detach → "Jump to live" reattaches; staleness banner at 15 min
- [ ] Published SF trip < 2 s on 4G; exiftool finds zero GPS EXIF in published photos and video posters, and no place, device or date metadata in published voice notes and videos; no zone points in route/events
- [ ] Owner-mode insert appears in place on refresh; deep link `#e=…` restores event + map position
- [ ] Owner mode deletes a trip that has ended from its page, from the page a hidden trip shows the owner and from the homepage's list, after a confirmation that names it; a live or held trip offers no delete
- [ ] Re-publish of a trip that friends do not see asks first, on the page a hidden trip shows the owner, in the homepage's list and in the gear of a page loaded before the trip was hidden; Cancel sends nothing
- [ ] Editing a stray from the homepage starts from its whole text, also when the atlas holds a 200-character excerpt
- [ ] An event that arrives inside the debounce window is on its page within the window plus one schedule interval (1 min 45 s), with no further event
- [ ] A trip whose `trip_end` is in the graph when the graph stops answering has a page from the archive at once, and every capture that the graph holds on it once the graph answers a tick, with no further event
- [ ] A page that is pending when an outage begins shows every archived event once the graph answers a tick, also those that the graph-writer gave up, and a trip whose `trip_end` is among them is `archived`
- [ ] A trip started with "Publish while live" off has no page and no `trips/index.json` or atlas entry until its `trip_end`, which publishes it as `archived`; `POST /v1/trips/{tripId}/publish` releases it earlier. Until then MCP answers friends as if it did not exist (§7.3)
- [ ] Homepage atlas (§9.7): every visible trip + every untripped whitelisted stray renders (location-less strays list temporally); `atlas/data.json` contains no `llm_exchange`, no zone-interior coordinates, no device metadata; a trip card clicks through to `/trips/<id>/`

### 9.7 Atlas / homepage (added 2026-07)

**Surface.** `/` — with no `?trip=` and no `/trips/<id>/` path — renders the **Atlas**: one zoomable world map of every published-type data point. Two halves, one file (`atlas/data.json`, schema `atlas.v1`, strict zod in `services/publisher/src/schema.ts`):

- **Trips** (live + archived): id, name, dates, status, a decimated route silhouette (≤ 100 pts), bbox, event/photo counts. Maintained incrementally — every `publishTrip` (final pass §9.2 *and* live path §9.3) upserts its own entry. This file and `trips/index.json` hold many trips and have several writers (both publishers and the API's takedown), so every change is a read, an edit that writes nothing when nothing changed, and a write with `If-Match` on the ETag read. A lost write reads again, so neither a publish nor another trip's takedown is reverted; after three lost writes the publish or takedown fails and is run again.
- **Strays** (untripped events): the envelope's `tripId` is nullable (§3.2) and untripped events previously had no web destination. Now the live-publisher turns each untripped *whitelisted* envelope into a debounced regeneration of the strays half (dedicated ledger marker `ATLAS/PUBLISH` — its own pk, so no tripId can collide with it — default 45 s, `WOS_DEBOUNCE_SEC` still the §16.7 lever): load untripped events (graph standalone-Event query primary, S3-archive `tripId===null` scan fallback), whitelist-filter, zone-scrub, publish photo variants under `atlas/assets/<eventId>.jpg` (+`.thumb.jpg`, EXIF-stripped like every asset), write text as ≤ 200-char excerpts. A stray `bot_reply` names the stray it answers in `replyTo`, which owner mode uses (§9.4); the key is left out when the atlas does not list the question. Strays without coordinates still publish (`coords: null`) — they surface temporally in the homepage's list, just without a map dot. An empty strays set is valid (no publishTrip-style zero-events throw). A touch inside the window marks the atlas marker pending, as a skipped batch does for a trip (§9.3), and the first schedule tick or consumer invocation after the window regenerates the strays. A debounced stray is therefore visible after at most one window plus one schedule interval. A homepage built from the archive because the graph did not answer stays pending, like a trip page (§9.3).

**Decision: fully public.** The atlas is the blog's front door — it is not access-controlled. Privacy holds because every layer it inherits already holds: (a) the `PUBLISHED_EVENT_TYPES` whitelist governs types — **`llm_exchange` stays excluded**, and the §9.2 rule stands doubly here: adding a type to the whitelist now also exposes its *strays* retroactively, so whitelist additions remain privacy decisions; (b) the zone scrub applies to every coordinate (trip entries derive from already-scrubbed `data.json` content; strays run `scrubEventCoords` against the server DDB zone copy); (c) the strict `atlas.v1` schema structurally rejects device metadata — and matters most here, since this is now the widest file (every trip *and* every stray); (d) hidden, held and deleted trips (ledger `TRIP#<id>/STATE` visibility overlay and `deletedAt`, docs/UNPUBLISH_PLAN.md, and the §9.3 hold) are excluded, a rebuild from the archive also skips a trip whose `trip_delete` is archived, and any rebuild leaves out an unpublished trip whose `trip_start` is not stored (§9.3) — for the overlay, absent item/field/table = visible, but a *failing* read fails the publish (fail closed): a transient DDB error must never silently re-expose an owner-hidden trip; (e) a stray voice note or video carries `media` pointing at the cleaned copy under `atlas/assets/<eventId>.m4a` or `.mp4`, and a stray video's poster fills `asset` and `thumb` (§9.2).

**Cadence.** Trip half: on every publish, both cadences. Strays half: debounced live-publisher regeneration on untripped arrivals; a stray inside the window is marked pending and published by the one-minute schedule (§9.3). Backfill/repair: `just publish --atlas` force-rebuilds the whole file (all visible trips from graph/archive + all strays) — needed exactly once for data published before the atlas existed. The rebuild loads every trip before it writes and asks the ledger again at the write, so a trip taken down in the meantime stays off the map, and an entry that a publish added or changed in the meantime stays. Deploy ordering is not load-bearing: if a live stray beats that backfill, creating the atlas from nothing seeds its trips half from `trips/index.json` (bbox/route null — each trip's next publish self-heals its entry), so a fresh atlas can never shadow already-published trips behind an empty homepage. `atlas/data.json` rides the existing CloudFront `*/data.json` 30 s behavior and the viewer polls it every 30 s while any trip is live (§9.3 pattern), so a live trip's head wiggles on the homepage too.

**Viewer.** The SPA shell branches on config: atlas mode (no trip selector) vs trip mode — zero infra change ('/' already serves the shell; `/trips/<id>/` deep links and `?trip=` behave exactly as before, and `DEFAULT_TRIP` survives as the `?trip=` sanitize fallback). Map: per-trip route hues (golden-angle rotation), hover/click highlights a route and raises a trip card that links through to `/trips/<id>/`; strays are type-colored dots with a text/thumb/timestamp popup, which opens above its stray while the map eases, and zooms in where the edge of the world would cut the popup off, until the whole popup fits below the basemap menu, with a tall photo or video shrunk and a long text scrolling where the map is small; a stray with `media` (§9.2; `src` is relative to `atlas/`, as `thumb` is) shows its player in the popup in place of the thumb, and under its row in the list, where it loads nothing until played. Side panel (collapses under the 900 px breakpoint): trips newest-first + a temporal "Stray captures" list that includes the location-less ones. The committed fixture atlas (`web/public/fixtures/atlas/`) backs local dev and the Playwright homepage spec. With the owner token stored, the homepage also lists the owner's hidden and held trips under the map, from the API, and offers Edit and Delete on each stray (§9.4); `atlas/data.json` never holds the hidden and held trips.

---

## 10. WB-7 — Retroactive import + gap-fill

The label redesign makes this natural: a geotagged photo **is** a `:Geo` node, so a folder of old photos becomes a sparse but real TRACK — a trip skeleton made of the places you stopped to shoot.

### 10.1 `tools/import-photos.ts` (bulk, desktop)
1. Input: a folder of **unmodified originals** (Photos.app → File → Export → Export Unmodified Originals — modified exports may strip EXIF).
2. Parse with `exifr`: `DateTimeOriginal` + offset, GPS lat/lon/alt. Sort ascending.
3. Synthesize the trip: `--name "Iceland · Sep 2023"`, tripId = new UUID; `trip_start`/`trip_end` from first/last timestamps.
4. Per photo: **`eventId = uuidFrom(sha256(fileBytes))`** — re-running the import is a no-op (idempotency doing real work); compressed upload variant via sharp (original stays local); envelope with EXIF coords when present → `:Event:Photo:Geo:Imported`; `meta.importedAt = now`; `text` from any EXIF/IPTC caption.
5. POST chronologically, concurrency 3 (fast path applies for a fresh trip; splice covers stragglers). ~170 photos ≈ minutes.
6. Finish by printing `just publish --trip <id>` and the trip URL.

### 10.2 In-app light importer (P1 within this block)
PhotoKit date-range picker → same synthesis on-device, for casual "yesterday without the app" days. The CLI is the archive shovel; this is the teaspoon.

### 10.3 Filling the gaps
Three complementary mechanisms, all riding tenet 6 (capture-time authority) + splice:
1. **Owner-mode inserts** (§9.4) — the primary tool; works for any trip, from any browser, including the in-app Blog tab.
2. **Bot interview** (§8.1) — `@bot interview` surfaces the biggest holes with timestamps, turning curation into answering questions instead of staring at a timeline.
3. **Trip summary** — send a `trip_summary` event anytime (owner-mode composer offers it for imported trips, which never had an End-Trip sheet).

### 10.4 Acceptance
- [ ] A real old photo folder → browsable archived trip with a photo-built TRACK; re-run import → zero duplicates
- [ ] Photos lacking GPS import as non-Geo `:Photo:Imported` and anchor via `AT` when neighbors exist
- [ ] Interview → owner insert → splice: note lands between the right neighbors on both spines
- [ ] Published imported trip passes the same EXIF/zone scrub checks

---

## 11. WB-8 — Stream intelligence (Flink)

*The Flink upskill block. Deliberately Java 17 + the DataStream API (the industry-standard Flink skillset), Gradle project in `flink/`. Honest note: at this volume a Lambda could compute stays — Flink is here because learning Flink is a stated goal, so the design hands it jobs where Flink concepts genuinely bite.*

### 11.1 The application: `wos-stream-intelligence`
One MSF application, two keyed operators over `wos.events.v1` (keyBy tripId, **event time** from `createdAt`):

1. **Stay-point detector** — watermarks with ~5 min bounded out-of-orderness (**teaching note #4:** the app's batched uploads make late data a real, daily phenomenon here, not a textbook hypothetical — watermarks earn their keep). Custom `KeyedProcessFunction` (or session windows): cluster consecutive `:Geo` events within 150 m; when a cluster spans ≥ 10 min and breaks, emit a `stay` envelope `{centroid, start, end, durationMin}` → `wos.derived.v1` → graph-writer persists `:Event:Stay:Geo:Derived`, live-publisher badges the map. The job reads the original fixes and skips `event_edit`, `event_delete` and `trip_delete`, which describe other events or the whole trip, so stays and live statistics keep the times and places as captured; the graph-writer and the publishers remove a stay once an event with coordinates captured during it is deleted (§3 edits and deletes).
2. **Live stats** — 60 s tumbling windows per live trip: km-so-far (haversine over Geo deltas), rolling pace, event counts → `wos.derived.v1` → merged into `live.json`.

### 11.2 Lifecycle & cost
MSF bills $0.11/KPU-hr with a 2-KPU minimum while a streaming app runs (1 processing + 1 orchestration) → ~**$5.30/day while live, $0 otherwise**. So: `just live-up` starts the app at trip start (stop with a **savepoint** at trip end — teaching note #5: savepoint → restore is the Flink state-management muscle) and `just live-down` stops it. The same start/stop is also reachable from the phone via `POST /v1/live` (§5.6a) so a live trip doesn't strand the owner needing a laptop — same restore-on-start / savepoint-on-stop, deliberately WYSIWYG (no auto-off). Retro trips get stays by replaying the trip through the topic with the app up for an hour, or via local `flink run` on the Docker compose in `flink/dev/`.

### 11.3 Acceptance
- [ ] MiniCluster harness test: synthetic trip with deliberately late batches → correct stays, none duplicated, none split by lateness within the watermark bound
- [ ] Live walk: stay appears on the live page within ~2 min of leaving a 15-min coffee stop; km-so-far within 5% of the app's own tally
- [ ] `live-down` savepoints; `live-up` restores without reprocessing the whole topic

---

## 12. Friend prompt book (ship in README + as MCP prompts + a printable card)

The bridge for not-so-AI-forward friends is **zero blank-page**: the top eight ship as MCP prompt templates (slash-commands in their client), the trip page footer shows three copy-paste starters + a QR to the MCP setup instructions.

**Starters (copy-paste, no skill required)**
1. "Where's Mike right now?" *(live mode: current head, staleness and all)*
2. "What's the latest thing Mike saw? Show me."
3. "Give me the 60-second recap of Mike's trip."
4. "Pick his best photo of the day and tell me why you think he took it."

**Storytelling**
5. "Narrate Mike's Tuesday like a nature documentary. He is the wildlife."
6. "You're a noir detective. Reconstruct his afternoon strictly from the evidence: timestamps, positions, one suspicious coffee shop."
7. "Write the postcard he forgot to send from wherever he lingered longest."
8. "Tell the day from the city's point of view — the sidewalk, the ferry, the ramen counter watching him pass."
9. "Read his notes in order and chart the emotional arc of the trip in one paragraph."

**Investigations (the graph flexes)**
10. "Where did he dwell longest, and what did he capture there?" *(stays + AT)*
11. "Did he ever double back? Was he lost, or did something pull him back?" *(TRACK self-proximity)*
12. "Find the strangest 20 minutes of the trip and defend your choice."
13. "Reconstruct lunch: when, where, and cite your evidence."
14. "How was he moving at 3pm — walking, riding, driving? Show your reasoning from the fix spacing."
15. "What was the weather doing when he took this photo?" *(their AI joins timestamp+coords to a web lookup — cross-source is where agents shine)*

**Companion / practical**
16. "Turn his best three hours into a walking itinerary I can do next month, with times."
17. "I'm standing at ⟨place⟩ — was Mike ever near here? What did he think?" *(cross-trip, unlocked by WB-7)*
18. "What would he have seen if he'd turned left at the park instead? Speculate, then flag it as speculation."

**Games**
19. "Quiz me: read me a caption, I guess the neighborhood. Three rounds, keep score."
20. "Two truths and a lie about Mike's Tuesday — build all three from the data."
21. "Ghost race: his walking route, my bike. Estimate my time to beat him."

**Meta**
22. "Summarize the running conversation between Mike and his bot. What's their dynamic?"

---

## 13. CI/CD — GitHub Actions (per-component, path-filtered)

Bootstrap once: deploy `WosCiStack` (GitHub OIDC provider + a deploy role trust-scoped to `repo:mike/wandering-os:ref:refs/heads/main` and `repo:mike/wandering-os:environment:prod`) — **no long-lived AWS keys in GitHub.** Each component splits into a **CI** workflow (`*-ci.yml`, auto on `pull_request` + push to `main`) and, where it deploys, a **manual** deploy workflow (`*-deploy.yml`, `workflow_dispatch` only, dispatched against `main`). All workflows: `concurrency: {group: <name>, cancel-in-progress: false}`; deploy workflows keep `environment: prod` and a `github.ref == 'refs/heads/main'` guard, so a stray dispatch on a feature branch is skipped, not shipped. **Routine changes no longer auto-deploy on merge** — an operator dispatches the deploy workflow when ready (there is one shared environment).

| Workflow file | Trigger | Jobs |
|---|---|---|
| `backend-ci.yml` | PR + push `main` (`services/**`, `infra/**`, `tools/**`, `web/src/securityHeaders.ts`, `package.json`, `package-lock.json`) | workspace tests + coverage gates, `cdk synth` |
| `backend-deploy.yml` | `workflow_dispatch` (manual, dispatched against `main`) | OIDC assume → preserve stored Confluent bootstrap → `cdk deploy --all --require-approval never` → post-deploy smoke (§15) |
| `web-ci.yml` | PR + push `main` (`web/**`, `package.json`, `package-lock.json`) | vitest + Playwright vs fixtures, build |
| `web-deploy.yml` | `workflow_dispatch` (manual) | build → `aws s3 sync` → CloudFront invalidation |
| `flink-ci.yml` | PR + push `main` (`flink/**`) | `gradle test shadowJar` (MiniCluster tests and the JAR `flink-deploy.yml` ships) |
| `flink-deploy.yml` | `workflow_dispatch` (manual) | `gradle shadowJar` → upload to artifacts bucket (MSF picks up on next `live-up`) |
| `app-ci.yml` | PR + push `main` (`app/**`) | `xcodebuild build + test` on `macos-latest` — CI only, no signing; device deploys are local via `tools/flash.sh` |

Illustrative pattern — a CI file (auto) and its deploy file (manual):

```yaml
# backend-ci.yml — runs on every PR and push to main
name: backend · CI (test + cdk synth)
on:
  pull_request: { paths: ["services/**", "infra/**", ".github/workflows/backend-ci.yml"] }
  push: { branches: [main], paths: ["services/**", "infra/**", ".github/workflows/backend-ci.yml"] }
permissions: { contents: read }
concurrency: { group: backend-ci, cancel-in-progress: false }
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with: { node-version: 26, cache: npm }
      - run: npm ci && npm test --workspaces -- --coverage
      - run: npx cdk synth --quiet
        working-directory: infra
```

```yaml
# backend-deploy.yml — manual only; dispatched against main (gh workflow run backend-deploy.yml --ref main)
name: backend · DEPLOY (cdk deploy → prod)
on: { workflow_dispatch: {} }
permissions: { id-token: write, contents: read }
concurrency: { group: backend-deploy, cancel-in-progress: false }
jobs:
  deploy:
    if: github.ref == 'refs/heads/main' && vars.WOS_DEPLOY_ROLE != ''
    environment: prod
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: aws-actions/configure-aws-credentials@v6
        with: { role-to-assume: "${{ vars.WOS_DEPLOY_ROLE }}", aws-region: us-east-1 }
      - run: npm ci && npx cdk deploy --all --require-approval never
        working-directory: infra
      - run: npm run smoke   # §15 post-deploy check
```

---

## 14. Out of scope — backlog (do not build now)

1. Comments (tiny API → DynamoDB, moderation flag, read-only render; footer slot reserved).
2. Auto-insert of conversational interview answers as backdated notes.
3. inReach MapShare KML poller (the off-grid Maine answer; Starlink at camp already just drains the Outbox).
4. Landmark/POI enrichment (`:Place` nodes) — deferred to keep v1 spartan.
5. Schema Registry + Avro on the bus (a fine second Kafka lesson).
6. GPX export MCP tool; offline map tiles; multi-user auth beyond bearer tokens; cheaper graph deployment (revisit when the Neptune line item annoys you).

---

## 15. Testing strategy — TDD from the start

**Directive (also in CLAUDE.md):** for every behavior in `services/`, `flink/`, and `web/src/lib`, write the failing test first. Infra and SwiftUI view code are exempt from test-first but not from acceptance tests. CI gates (§13): services ≥ 80% line coverage; **100% branch coverage** on the pure-logic modules where bugs are silent and costly: `scrub.ts` (zones + device-metadata filtering), `media.ts` (the voice note and video cleaner), `chains.ts` and `runs.ts` (chain rewiring), `labels.ts` (graph labels and properties), `batching.swift`/`zoneFilter.swift`, `envelope.ts` (back-compat synthesis).

| Layer | Tooling | Non-negotiable cases |
|---|---|---|
| Event contract | vitest + zod | **Golden fixtures**: real captured v0.1.0 payloads (location, stream, photo, note) parse forever; synthesized eventId is stable |
| Produce/consume λ | vitest + `aws-sdk-client-mock` | multipart golden files; 4 MB boundary → 413 wording; duplicate → single Kafka record; token roles |
| Uploads λ + produce by reference | vitest; links signed offline with the real presigner | link signed for one key, exact length and content type, with no checksum parameter; caps per type; staged upload copied then deleted; a file at the final key is kept and any staged copy deleted, for a retry after the copy and against a later upload; `409 upload_missing` before the ledger put; a key for another event → 400 with no S3 call |
| Kafka path | **testcontainers (Redpanda)** | produce→consume round-trip; **duplicate-delivery test for every consumer** (at-least-once is a promise the tests must cash); DLT routing on poison message |
| graph-writer | integration vs an ephemeral Neo4j testcontainer (`WOS_GRAPH_URI` optionally points a run at an external graph — `test-` tripId prefix + teardown) | fast path; **property-based splice test**: N events, random insertion order → NEXT and TRACK chains ≡ sorted order, FIRST correct, AT re-anchored; the same orders in Kafka batches of several sizes ≡ one event per batch, graph and ledger; an upper bound on the round trips of each kind of new event and of a run of location fixes, at the end of a trip and in a gap; Day bucketing across tz boundaries; Neptune openCypher dialect assertions |
| Scrubbing | vitest + `exiftool` in CI | zone interior/boundary/exterior points; retroactive zone applies to pre-zone fixes; published asset has zero GPS EXIF, a published voice note or video keeps no place, device or date tag, its timed location track included, and a video's poster and stored copy keep nothing of cover art stamped with a place and a camera (stamp with exiftool, clean, assert) |
| Bot | vitest, mocked Anthropic | trigger parsing; loop guard; image downscale path; interview gap-finder on a fixture trip; a failed sign-in check reserves no reply slot, nor do the retries of a job whose token renewal was refused |
| MCP | integration | read-only denylist + IAM rejection; LIMIT injection; privacy filter inside `query_graph` rows; tools per tier (`query_graph` for the owner token only); a trip without a ledger STATE row withheld from friends; `graph://stats` without the trips withheld from the caller; untripped events for friends ≡ the strays in `atlas/data.json`; a delete that only the ledger has gives the answers of one the graph has applied |
| Flink | JUnit + MiniCluster harness | late-batch stay correctness within watermark bound; window boundaries; savepoint→restore idempotency |
| Web | vitest + testing-library; Playwright vs fixtures | **brush-link invariant**: all five `activeIndex` writers converge, no drift after 100 random interactions; live follow→detach→rejoin; deep-link restore |
| Swift | XCTest (logic extracted into pure types) | batch flush policy (60 s / 20 fixes / on-capture); zone filter; envelope builder; TripManager lifecycle; trip lifecycle (ending stops tracking, markers follow the last fixes, marker places, §4.11); tracking after a relaunch (goes on during a trip, also when HealthKit launched the app for a workout; off when it was off, and for a paused, ended or deleted trip, no permission or unreadable zones; stored zones apply to the first fix, §4.3); capture-location policy (reuse ≤ 60 s fix / 5 s one-shot bound / zone-omit / no-clobber merge, §4.10); deleting a trip (offered only once it has ended; the `trip_delete` as JSON; events kept until it is accepted; discard, refusal and relaunch) and captures saved after it; an event on the phone following the server (edits accepted, refused and discarded, alone and in pairs; the server's answer with the waiting edits on top, and one from before an accepted edit; the edit sheet while its event changes; an event deleted on the website, §4.1); files over 4 MiB (exactly 4 MiB inline, link request and PUT shape, by-reference events last, 403 → new link, 409 → upload again, 413 final, relaunch and force quit, Wi-Fi gate, cancel and delete); video preparation (H.264 + AAC in MP4 with cover art and no place, device or date metadata, from an HEVC clip written in the test); 60 s clip and 30 min voice-note limits; workout import (trip choice, deleted trips left out; derived ids matching `uuidFromSha256`; metadata keys without coordinates; each route filter; the route backlog, which waits while zones may be missing and drops the routes of a deleted trip; an edited workout read again; routes last in a pass; importer against a fake HealthKit source, §4.12) |
| E2E smoke | `npm run smoke` post-deploy in Actions | POST fixture event → poll ledger until BOTH `archived` AND `graphed` (asserts the archive path end-to-end) → assert node via MCP `get_event` → PUT 16 bytes to S3 through a `/v1/uploads` link → re-POST the event naming the upload (`duplicate:true`, file copied to `assets/`) → `409 upload_missing` for an upload nobody made → clean up the ledger row + graph node + S3 archive object. The only test of the presigned link and the copy against real S3; each run leaves the 16-byte file under `assets/` |

---

## 16. FinOps — cost model, monitoring & budget

### 16.1 The shape of the bill

**~95% of this system's cost is fixed always-on infrastructure; viewer traffic is approximately free.** Pages serve through CloudFront (always-free tier: 1 TB egress + 10M requests/month), basemap tiles come from OpenFreeMap's servers (their bandwidth, not ours), and ingest is owner-only at KB–MB scale. A fully engaged visitor pulls ~10–20 MB (data.json + thumbs + a dozen full images), so 1,000 viral visitors ≈ 20 GB ≪ 1 TB. A video downloads when it is played, up to its whole file: at most 100 MB, about 56 MB for a minute of 720p. 1,000 visitors who each play three one-minute clips through ≈ 170 GB, still inside the free terabyte. **"20 viewers vs 1,000 viewers" moves the bill by single-digit dollars, not multiples** — the levers that matter are which boxes are on 24/7.

Steady-month scenarios, default lean config (**Aura Pro 1 GB + Confluent Basic + MSF-on-live**):

| Component | Lowkey (~20 viewers) | Viral month (~1,000 viewers + agent swarm) |
|---|---|---|
| AuraDB Professional, 1 GB (~$0.09/hr, storage/IO/backup/transfer bundled) | ~$66 | ~$66 — capacity-priced, so load makes it *slower*, never *pricier* |
| Confluent Basic (no base price; throughput ~$0.014–0.05/GB + storage ~$0.08/GB-mo post-3× replication) | ~$1–5 | ~$2–8 (three consumer groups re-read everything; the graph-writer writes each record again to `wos.graphed.v1`) |
| Flink (MSF): $0.11/KPU-hr × 2-KPU min, per-second billing | ~$5.30/live-day | same |
| API GW + λ + DynamoDB + S3 (includes the 30-minute dependency check) | < $4 | ~$5–10 (MCP invocations, ledger reads) |
| Pending-rebuild schedule (WosWebStack): EventBridge rule → live-publisher every minute, ~43,800 runs/month, one ledger query each when nothing is pending | ~$0.15 (~$0.01 inside the Lambda free tier) | ~$0.15 — set by the clock, independent of viewers |
| CloudFront + AWS egress | ~$0 (inside free tiers) | ~$1–5 (presigned S3 image pulls by agents — see 16.5) |
| Route 53 hosted zone (WosDnsStack; ACM certs free) | ~$0.50 | ~$0.50 |
| WAF web ACL + `/mcp` rate rule (WosWebStack) | ~$6 | ~$6 (+$0.60/M req) |
| CloudWatch: dashboard `wos-overview` + saved query `WosTrace` (WosObservabilityStack), API access log (WosApiStack), the `RebuildFailures` custom metric with its alarm and the alarm on dropped publishes, the ninth and tenth alarms (WosWebStack) | ~$0 inside the free tier: 3 dashboards of up to 50 metrics (this one holds 47), 10 alarms (all in use; each further one costs $0.10/mo), 10 custom metrics, 5 GB of logs; an access-log line is ~0.4 KB. $3/mo if the AWS organization already uses its 3 free dashboards | ~$0 — the API serves only the owner, and viewers read CloudFront |
| Anthropic API (owner-triggered only) | ~$1–3 | ~$1–3 |
| **Total** | **~$79–92** + live-days | **~$85–107** + live-days |

For comparison, the v1.1 spec with Neptune Serverless runs ~$20–35/mo higher at the floor, and Neptune's usage-priced NCUs can *scale up* under a viral agent swarm (more cost), where Aura's fixed capacity degrades gracefully (more latency). For a personal blog, "slow for an afternoon" is the better failure mode than "surprise bill."

### 16.2 D-3 — graph provider (default: **Neo4j AuraDB Professional**)

- **Pricing:** Pro bills hourly by provisioned capacity — smallest instance 1 GB at ~$0.09/hr ≈ $66/mo — and the price **bundles storage, IO, backups, and data transfer** (vs Neptune's unbundled instance+storage+IO model). Minimum 1 GB, single-zone, daily backups with 7-day retention, no SLA — all fine for a blog.
- **CI uses a throwaway container, not prod:** integration tests spin up an ephemeral Neo4j 5 testcontainer per run, so CI never touches — or bills — the prod graph, with no shared state to collide across concurrent runs. `WOS_GRAPH_URI` can still point a run at a managed instance if Aura-specific behaviour ever needs validating.
- **What we gain:** full Cypher (no openCypher-subset landmines), the neo4j-driver ecosystem, deletion of the entire VPC + endpoints from `WosGraphStack` (≈ –$8/mo and much less CDK), a résumé-transferable skill, and an escape from single-cloud gravity.
- **What we give up:** Neptune's IAM-level read-only enforcement (replaced by `executeRead` read transactions + denylist, §7.1 — RBAC users would need Business Critical at ~$146/GB, not worth it) and single-console AWS billing.
- **Placement:** provision on **AWS us-east-1** via the marketplace listing so the wire to the λs is short and billing lands on the AWS invoice.
- **Exit costs are ~zero by design:** tenet 1 means switching Aura ↔ Neptune ↔ anything-Cypher is `just replay` against a new endpoint. The S3 archive makes the graph provider a two-hour decision, not a marriage. Revisit if the graph outgrows 1–2 GB RAM (years away at KB-scale events).

### 16.3 Streaming landscape (D-2 extended)

| Option | ~Cost at this volume | Tradeoff summary |
|---|---|---|
| **Confluent Cloud Basic** (default) | **no base price, scale-to-zero when idle**; throughput ~$0.014–0.05/GB, storage ~$0.03–0.08/GB-mo (billed post-3×-replication) → low single digits/mo; $400/30-day signup credit | Real Kafka API, Schema Registry available, zero ops. Finite cheap-tier retention → the S3 archiver stays system-of-record. |
| **Redpanda Serverless** | usage-based (ingress/egress/partitions/retention), no base cost; priced comparably to Confluent Basic; $100–300 trial credits | Kafka-compatible, 99.9% SLA, PrivateLink available on the cheap tier. Legit peer of Confluent here — pick on DX taste. Not "real" Apache Kafka internals, which matters only for the upskilling story. |
| **Self-managed KRaft, 1 node** (`kafkaMode=selfhost`) | t4g.small + 20 GB EBS ≈ $15/mo | Maximum broker-ops learning; the phone's Outbox buffers through downtime. Do it deliberately, not the night before a trip. |
| MSK Serverless / Provisioned | ~$547/mo base / min 3 brokers ~$460/mo | Ruled out at personal scale. |
| **Flink — MSF, on-live** (default) | $0.11/KPU-hr, 2-KPU min, per-second billing → ~$5.30/live-day, $0 idle | Real Apache Flink, savepoint lifecycle practice built in. |
| Confluent Cloud for Apache Flink | $0.21/CFU-hr | One vendor for bus+compute; only worth it if always-on stream compute emerges. |
| Self-hosted Flink (Docker, `flink/dev/`) | $0 | Already required for local dev + retro batch runs. |
| *Honesty row:* a Lambda could compute stays | ~$0 | Flink is here because learning Flink is a requirement; the on-live lifecycle keeps that honesty cheap. |

### 16.4 Snowflake sidebar

Snowflake is neither a graph nor a bus, so it can't replace Aura or Kafka here. Where it *could* slot: as an **analytics sink** — the Kafka connector or Snowpipe Streaming lands events in a RAW table, and Dynamic Tables give declarative incremental transforms (the batch cousin of the Flink job). The economics say not yet: warehouse credits (~$2–4/credit, and an XS warehouse burns 1 credit/hr while running) mean an hour of casual querying costs more than a day of this entire stack, and it's a second cloud with its own egress. **The zero-copy path instead (backlog):** evolve the S3 archive to **Iceberg** format — then Snowflake, Athena, or DuckDB can query the event log *in place*, no pipeline, no second copy, no transfer. That gets the résumé line without the invoice.

### 16.5 Data-transfer map

| Flow | Rate | Monthly reality |
|---|---|---|
| Phone → API GW (ingest) | inbound to AWS: free | $0 |
| Phone → S3 (presigned uploads, files over 4 MB) | inbound to AWS: free; PUT and COPY requests $0.005 per 1,000 | $0 |
| produce λ → Confluent (~1–2 GB/mo active) | AWS DTO $0.09/GB worst case (public path; less if same-region AWS-hosted) + Confluent's per-GB write | well under $1 |
| Confluent → λ ESMs (3 groups, ~3–6 GB/mo) | inbound to AWS free; Confluent bills its own per-GB egress | ~$0.10–0.30 |
| λ ↔ Aura (KB-scale queries; transfer bundled in Aura's price; instance on AWS us-east-1) | ~free | ~$0 |
| S3 → CloudFront → browsers (pages, photos, voice notes, videos) | free to 1 TB/mo | $0 even viral; about 18,000 full plays of a 56 MB clip fill the terabyte |
| **S3 presigned → agents (MCP `get_event` images)** | standard DTO $0.09/GB after the account's free 100 GB | **the one real leak at viral scale** (~1,000 agents × 10 images × 1.5 MB ≈ 15 GB ≈ $1.35). FinOps action: switch attachment links to **CloudFront signed URLs** so this rides the free tier — promoted from backlog to do-when-convenient. |
| OpenFreeMap tiles → browsers | their bill | $0 (be a good citizen — donate) |

Rule of thumb: at KB envelopes and ≤ 2 MB compressed photos, transfer is noise. Video arrives through upload links at up to 250 MB a file. Inbound transfer is free and the stored bytes cost $0.023/GB-month, kept for good, so 10 GB of clips is about $0.23 a month. A published video (H.264, up to 100 MB) is stored twice: the original in the assets bucket and a cleaned copy of about the same size in the web bucket, so 100 one-minute 720p clips (about 56 MB each) come to about 11 GB, or $0.26 a month. Friends play the copy through CloudFront (the row above). The original leaves AWS through one path, the owner-only presigned link from MCP `get_event`: about 2 cents for a 200 MB file once the month's free 100 GB is spent.

CloudFront invalidations: trip takedown (§5.6 `DELETE /v1/trips/{tripId}`) issues **one wildcard path** (`/trips/<id>/*`) per takedown — the first 1,000 invalidation paths/month are free and a wildcard counts as one path, so this is $0 at personal scale; per-object paths would bill $0.005 each, which is why the handler never enumerates keys into the invalidation. The live-publisher adds one more wildcard path per deleted trip (§9.3).

### 16.6 Monitoring, budgets, and guardrails (the machinery)

1. **Tagging standard:** `project=wandering-os`, `stack=<WosXxx>`, `env=prod|ci` on every construct, enforced by a CDK Aspect with a **synth-time test that fails untagged resources** (TDD applies to FinOps too). Activate cost-allocation tags; save a Cost Explorer report grouped by `stack`.
2. **AWS Budgets:** $60/mo — alerts at 50/80/100% of actual and 100% of forecast → email + SNS. Hard-review threshold $120; CloudWatch billing alarm at $150 as belt-and-suspenders.
3. **Cost Anomaly Detection:** account monitor, alert on ≥ $10 impact.
4. **Vendor-side limits:** Confluent billing alert at $10; Aura consumption checked in-console monthly; Anthropic workspace spend cap $10/mo.
5. **`just cost-report`:** Cost Explorer API → last 30 days by stack, plus vendor line items pasted from consoles, plus the two **unit-economics KPIs: $/live-trip-day and $/published-trip**. If the platform can't publish a trip for single-digit dollars, something regressed.
6. **Monthly ritual (first Friday, 15 min):** run cost-report; check DLT depth is zero (poison-message loops silently burn λ + Confluent reads); delete `test-` graph data and CI leftovers; eyeball the presigned-bytes metric; kill any §14 experiments left running.
7. **Alarms (ten, each emailing through the `CostAlerts` topic):** the 30-minute dependency check failing, DLT depth ≥ 1, consumer `OffsetLag` sustained (four), live-publisher rebuilds failing in 3 of 12 five-minute periods, a publish that Lambda gave up on after three failed runs, API 5xx rate, estimated charges above $150. Budget thresholds email on their own (item 2).
8. **Tracing one event:** `/v1/produce` logs each event it accepts with the request id and stamps that id on the Kafka record. Each consumer logs every batch (event ids, partition spans), and the archiver, graph-writer and responder every record (ids, topic/partition/offset, lag, duration, request id). `just trace <eventId>` prints the ledger row and the lines that name the event, found by a Logs Insights query over the `Wos` log groups at $0.005 per GB scanned. The event id, the request id and the ledger join the stages, so the system uses no X-Ray, Powertools or OpenTelemetry. An event writes about 4 KB of log lines over all its stages when it is posted alone and about 1.4 KB when it comes in a batch, Lambda's own lines included. A 5,000-event day writes about 7 MB and a three-week trip about 0.15 GB, inside the 5 GB monthly CloudWatch Logs free tier. Lambda log groups keep 30 days. The HTTP API writes one access-log line per request (route, status, latencies, the function's request id; no IP address), kept 30 days, which `just trace` shows as `api-access`. The saved Logs Insights query `WosTrace` runs the same search in the console.
9. **Dashboard `wos-overview` (WosObservabilityStack):** the state of every alarm and the metrics of every stage on one page, with the newest error and warning lines. Synth tests fail when a project function or an alarm is missing from it, or when it holds more than the 50 metrics of a free dashboard.

### 16.7 Kill-switch runbook (ordered; if a bill spikes or virality bites)

1. `just live-down` — Flink to $0 immediately.
2. Raise live-publisher debounce 45 s → 5 min (cuts page regeneration and Confluent re-reads). Scheduled rebuilds of pending pages wait for the same window.
3. Flip MCP attachment links to CloudFront signed URLs (zeroes S3 DTO).
4. Rate-limit friend tokens at the MCP λ (env var, e.g. 60 req/hr/token).
5. Pause the Aura instance — **the published pages keep serving**, because data.json is static and publishing never requires the graph to be up (§9.2). A publish gives up on the paused graph after five to eight seconds and builds the page from the archive. MCP and owner-mode inserts pause with it. Events that arrive meanwhile go to the DLT after the graph-writer's retries, and a replay after the resume adds them to the graph and the pages (GETTING_STARTED §18.5). A page that the live-publisher built from the archive shows them sooner: it is built again at growing intervals during the pause and compared with the graph within six hours of the resume (§9.3). A page from Re-publish or `just publish` is built once and stays as it is until the replay or another publish. What the owner changes meanwhile still reaches the published pages, because the publishers read it from the ledger and the graph-writer forwards it without the graph (§6.2): a deleted trip loses its page, a deleted event leaves its page with its files, and an edited one shows its new text, time and place. From the resume on, MCP leaves out what was deleted, because it reads deletes from the ledger (§7.3), and shows an edited event as it was. The replay brings all of it into the graph.
6. Nuclear (never needed for a blog): CloudFront behavior swap to a static "back soon" page.

### 16.8 Security

32-byte random tokens stored as SHA-256 hashes in SSM; owner vs friend roles; friends reach only the MCP λ; graph creds (Aura) or IAM auth (Neptune) per D-3; buckets private behind CloudFront OAC; the site's Content-Security-Policy limits where a page can load from and send to, which bounds what an injected script could do with the owner token in `localStorage` (§9.1); Confluent + Aura credentials in Secrets Manager; the responder reaches Anthropic as its IAM role through workload identity federation (the rule, organization, service account and workspace IDs are CDK context and grant nothing); no secrets in repo or CDK context; GitHub deploys via OIDC only (routine deploys are a manual `workflow_dispatch` of the `*-deploy.yml` workflow against main — CI on merge only runs tests, not deploys; first deploy / break-glass is the `just bootstrap-*` recipes). Ops commands: `just live-up | live-down | replay | trace | publish --trip | mint-token | cost-report | flash`. One structured JSON logger in `services/shared`.

---

## 17. WB-9 — Device intelligence (new iPhone — committed)

Requires Apple Intelligence hardware (iPhone 15 Pro or later; the 12 Pro cannot run Apple Foundation Models — this block activates when the new phone arrives). All on-device outputs are **drafts the owner reviews** except tags. Envelope fields already reserved (§3.2), so no schema change.

1. **Offline captioning** — FoundationModels drafts photo captions and audio-memo summaries in airplane mode / backcountry → `meta.draftCaption`, surfaced for one-tap accept/edit before send. The feature that matters where Starlink isn't up.
2. **Auto-chapters** — hourly on-device summarization of the last hour's local events into a draft `note` (`meta.chapter = true`, graphed as `:Note:Derived`). A stream of fragments becomes a narrated day with zero typing.
3. **Entity/tag extraction** — guided generation pulls tags/entities from note text pre-ingest → `meta.tags[]`; the same pre-resolution-layer pattern as the receptionist architecture, applied to travel, cheapening and sharpening graph writes.
4. **End-Trip narrator** — drafts the trip summary from the full local event list, prefilled into the summary sheet.
5. **SpeechAnalyzer transcription** — replace the audio capture's transcript path with the iOS 26 on-device analyzer; faster and better offline.

Acceptance: airplane-mode day → captions/chapters queue and drain intact on reconnect; tags appear as node properties; narrator prefill edits cleanly.

---

## 18. Claude Code run plan

*Historical record: this is the build plan the repo was constructed from — the sessions have run and the artifacts below (including the CLAUDE.md starter) have since diverged from the live files. Kept for provenance; not maintained.*

### 18.1 Session order

| Session | Blocks | When | Output |
|---|---|---|---|
| S0 | Scaffold repo + CLAUDE.md + justfile + CI skeletons + shared schema pkg | Tonight, ~45 min | compiling skeleton, green trivial CI |
| S1 | WB-2 (Confluent mode) + WB-3 fast path | Tonight | phone on prod; **SF outbox drained into the graph** |
| S2 | WB-1 (§4.1–4.7) + flash.sh | Flight | trips, maps, profiles, zones, inbox, blog tab |
| S3 | WB-6 viewer + live mode vs fixtures | Flight | brushed-and-linked viewer locally |
| S4 | WB-3 completion (splice, replay) + WB-4 MCP | Landed | friends can query |
| S5 | WB-5 bot + interview | Landed | @bot round-trip |
| S6 | Publishers (live + final) + publish "SF · Jun–Jul 2026" | Landed | first live post |
| S7 | WB-7 importer + owner mode + first retro trip | Weekend | the back-catalog opens |
| S8 | WB-8 Flink | Next week | stays + live stats |
| S9 | WB-9 | New phone in hand | offline intelligence |

S2/S3 build and test fully locally (Xcode; Vite + fixtures) — resilient to plane Wi-Fi. If Confluent signup drags tonight, it's a 10-minute detour, not a blocker; do not fall back to SQS — the bus is a design requirement.

### 18.2 `CLAUDE.md` starter (repo root)

```markdown
# Wandering OS

Field-data platform: iOS capture app → Kafka event bus → S3 archive + Neptune
knowledge graph → MCP + bot + live-published trip pages. Spec: docs/PRD.md —
read the relevant work-block section plus §2–§3 before any task.

## Invariants (do not violate)
- Kafka (wos.events.v1) is the only path between ingest and consumers; S3 is
  the permanent archive; Neptune must always rebuild via `just replay`.
- /v1/produce accepts the v0.1.0 app payload (PRD §3.2) forever — golden
  fixtures prove it.
- Device `createdAt` is authoritative for ordering; the graph-writer splice
  path must keep both spines correct for out-of-order arrivals.
- Friend-facing surfaces (MCP, published pages, live.json) never expose device
  metadata or privacy-zone coordinates.
- TDD: failing test first for services/, flink/, web/src/lib. Coverage gates
  per PRD §15 are CI-blocking.
- FinOps invariants (PRD §16): every resource tagged project/stack/env (synth
  test enforces); budgets + anomaly alerts stay wired; no NAT gateways, no MSK;
  any new always-on resource needs a §16.1 cost-table entry in the same PR.

## Conventions
- TypeScript server-side; zod schemas in services/shared are the single event
  contract — import, never redefine. Flink is Java 17 + Gradle in flink/.
- CDK: one stack per PRD §5.1 row; `cdk synth` green before any commit.
- Kafka consumers are idempotent; every consumer ships a duplicate-delivery
  test before its handler logic.
- Graph dialect follows graphMode: aura (default) = full Cypher via
  neo4j-driver executeRead/executeWrite; neptune = openCypher subset. All
  access goes through services/shared/graph.ts. Integration tests hit a Neo4j
  testcontainer (locally and in CI); set WOS_GRAPH_URI to point a run at an
  external instance instead, tripId prefix `test-`, with teardown.
- Swift: match existing app style; SwiftUI + SwiftData; no new deps unasked.

## Commands
Deploy: just bootstrap-* for the first deploy / break-glass (GETTING_STARTED). After go-live, CI (*-ci.yml) runs tests on every PR/push, but deploys are manual — dispatch the *-deploy.yml workflow (e.g. gh workflow run backend-deploy.yml --ref main). No auto-deploy on merge.
just live-up | live-down | replay | publish --trip <id> | flash
npm test --workspaces · cd web && npm run dev · flink/gradlew -p flink test

## Verify against docs (don't trust memory)
Anthropic SDK/models: https://docs.claude.com/en/docs_site_map.md
MCP SDK: modelcontextprotocol.io · Aura/neo4j-driver: neo4j.com/docs
MSF + Neptune (if graphMode=neptune): AWS docs · Confluent ESM auth: AWS Lambda docs
Confluent ESM auth: AWS Lambda self-managed-Kafka event source docs
```

### 18.3 Session prompts (copy-paste)

- **S0:** "Read docs/PRD.md §2, §3, §13, §15. Scaffold the repo layout, CLAUDE.md, justfile, the four workflow skeletons, and services/shared with the zod event schema + golden legacy fixtures. TDD: schema tests first. Everything must build and CI must run green on a trivial PR."
- **S1:** "Read PRD §2, §3, §5, §6.1–6.2, §16.2. Implement WosCore/Bus/Api/Graph stacks (kafkaMode=confluent, graphMode=aura), produce/consume/zones handlers, archiver, and the graph-writer fast path. I'll provision the AuraDB Pro instance (prod) in the console and hand you the connection secrets. Tests first per §15 (Redpanda testcontainers for the bus path; splice/graph tests against a Neo4j testcontainer). Deploy, then post tools/fixtures/legacy-event.http and show me the trip in the graph."
- **S2:** "Read PRD §3 and §4. In app/, implement §4.1–4.7 in order, one commit each, building after each; extract batch policy and zone filter as pure tested types first. Then write tools/flash.sh and app/README.md per §4.8. Flag conflicts with the existing code structure instead of forcing the spec."
- **S3:** "Read PRD §9. Generate tools/fixtures.ts (live + archived variants), then build web/ against fixtures with your frontend-design skill. The brush-link invariant test and the live follow/detach Playwright test come first."
- **S4–S9:** same pattern — cite the section, tests first, acceptance checklist green before done.

---

*End of PRD v1.1. The Outbox is still full. Session 1 empties it.*
