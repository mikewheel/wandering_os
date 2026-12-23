# Unpublish: trip takedown

**Status: implemented (2026-07-06).** Shipped as designed, on the owner-only
trips surface from [the publish plan](./PUBLISH_TRIGGER_PLAN.md), with the
open decisions resolved: **no tombstone page** (a hidden trip's files answer
`403` like missing ones, since such a page leaks that the trip existed);
**DELETE on a live trip hides the page only** — capture continues and no
`trip_end` is emitted (takedown is a *web-visibility* verb, not a
trip-lifecycle verb); **whole-trip granularity** (per-event hide stays
backlog); **hidden trips stay archived and re-publishable** (no purge — hard
erase remains the separate break-glass CLI sketched below, still unbuilt).
MCP filters against the ledger overlay (the recommended option), never a
graph property.

Post-ship hardening (same day, review findings): DELETE also edits
`trips/index.json` (outside the swept prefix) and keys idempotency off a
`takedownCompletedAt` stamp written only after the full sweep succeeds, so a
mid-way failure retries instead of short-circuiting on the `visibility` flag;
`publishTrip` re-reads the overlay after the slow build, right before the
first web write, and again after the last one, so an unpublish issued
mid-publish wins; and MCP's `query_graph` additionally drops rows carrying
the hidden subgraph's identifying values, closing projections that never
return the tripId. The normative behavior lives in PRD §5.6/§7.3/§9.2–9.3.

## The trap: deleting a trip's data directly

The obvious design — delete the S3 objects, delete the graph node, delete the
ledger rows — collides head-on with two invariants (see `CLAUDE.md`):

> S3 is the permanent archive; the graph must always rebuild via `just replay`.

And MCP surfaces trips **straight from the graph** — `list_trips` is a bare
`MATCH (t:Trip)` ([`mcp/src/server.ts`](../services/mcp/src/server.ts)). So:

- Delete the `:Trip` **graph node** → the next `just replay` re-produces the
  archived `trip_start` and the graph-writer **recreates it**. The trip
  resurrects. A takedown that a routine rebuild undoes is not a takedown.
- Delete the trip's events from the **S3 archive** to stop that → violates "S3 is
  the permanent archive" and breaks golden-replay determinism. Off the table.

The conclusion is the whole design: **hide, don't delete.** Visibility is not an
event and must not live only on a replayable surface. It belongs in a durable
overlay *outside the event stream* — precisely where privacy zones already live
(a server-side DynamoDB copy that survives replay and applies retroactively,
PRD §4.6). Unpublish is "privacy zones, but for the whole trip."

Removing a trip for good goes through the event stream instead, which avoids
both collisions. The `trip_delete` event (PRD §3.2) is archived like any other
event. Its tombstone, `deletedAt` on `TRIP#<id>/STATE`, is written with
`visibility: hidden`, so every guard below applies to a deleted trip too. The
graph-writer removes the trip from the graph. `just replay` writes the
tombstone of every archived `trip_delete` before it sends anything and leaves
out the other events of a deleted trip, so a rebuild cannot recreate it. The
archive keeps the trip's events and originals.

## The model

```
 ledger  TRIP#<id>/STATE { status, visibility: 'visible' | 'hidden' }   ◀── source of truth
             ▲                    │ survives `just replay` (not an event)
   DELETE /v1/trips/<id>          │
   (owner-only, sets 'hidden')    ├────────────▶ every friend surface reads it:
                                  │
   web:  publisher/live-publisher REFUSE to (re)publish hidden  → delete
         trips/<id>/* from blog bucket + CloudFront invalidation → 403
   MCP:  list_trips + trip tools exclude hidden (scrub layer)
   app:  Blog-tab "Unpublish" button (same page, zero Swift)

   re-publish (un-hide): POST /v1/trips/<id>/publish clears the flag,
   invokes the final pass, page returns. The owner sends it from the
   gear on the trip page, from the hidden trip's own page, whose load
   error offers Re-publish and then waits for the trip, or from the
   homepage, which lists the hidden and held trips for the owner.
```

The events stay in the archive, the graph still rebuilds from them, but the
hidden flag — read from the ledger, never from the event log — keeps the trip off
every friend-facing surface across rebuilds.

## Step 1 — Visibility flag + route (~0.5 day)

Extend the owner-only `TripsFn` from the publish plan:

- `DELETE /v1/trips/{tripId}` → set `visibility: 'hidden'` on ledger
  `TRIP#<id>/STATE` (the same item `ledger.ts` already writes `status` to —
  [`services/api/src/ledger.ts`](../services/api/src/ledger.ts)). Owner-only,
  same `verifyToken` guard.
- Un-hide is not a new verb — it's the publish endpoint: `POST
  /v1/trips/{tripId}/publish` clears the flag and triggers the final pass, so the
  page comes back. Publish and unpublish are two verbs on one trips surface.
- Default is `visible` (absent flag = visible), so nothing existing changes.

## Step 2 — Web enforcement: pull the files + invalidate (~1 day)

On hide, the trip's public bytes must actually leave the edge:

- Delete `trips/<id>/data.json`, `trips/<id>/live.json`, and the trip's asset
  objects from the blog bucket ([`web-stack.ts`](../infra/lib/web-stack.ts)
  `blogBucket`). Grant `TripsFn` (or a delegated call into the publisher λ)
  `s3:DeleteObject` scoped to `trips/<id>/*`.
- **CloudFront invalidation** on `/trips/<id>/*` — currently invalidation is only
  a CI step (viewer deploys); takedown needs it at request time, so grant
  `cloudfront:CreateInvalidation` on the distribution. Invalidate with the single
  wildcard path `/trips/<id>/*` (one path = free tier; per-object paths bill
  $0.005 each — see FinOps below).
- After invalidation the trip's files answer `403`, as missing files do,
  instead of a tombstone `data.json` that renders "this trip was unpublished".

## Step 3 — Publisher guard: don't resurrect it (~0.5 day, the critical bit)

Both publishers regenerate pages from graph/archive data that still exists, so
without a guard they will **re-publish a hidden trip** on the next tick or CLI
run. Add a visibility check to the shared core
([`services/publisher/src/core.ts`](../services/publisher/src/core.ts)):

- `publishTrip(tripId)` reads `TRIP#<id>/STATE.visibility` first; if `hidden`, it
  deletes any residual `trips/<id>/*` and returns without writing. This makes the
  live-publisher (already holds `WOS_LEDGER_TABLE`) and the final-pass publisher
  both honor takedown — and makes hide **self-healing**: even a stray `just
  publish` re-hides instead of re-exposing.
- Duplicate-delivery / idempotency test ships first (Kafka-consumer discipline,
  `CLAUDE.md`): a hidden trip replayed through the live-publisher must produce
  zero web writes.

## Step 4 — MCP enforcement: filter hidden trips (~0.5–1 day)

`list_trips` and every trip-scoped tool read the graph, so filtering must key off
the ledger, not a graph property (a node property wouldn't survive replay):

- The MCP λ reads the hidden-trip set from the ledger (small, cached like the
  token/zone loaders) and drops those tripIds in the scrub layer
  ([`services/mcp/src/scrub.ts`](../services/mcp/src/scrub.ts)) — the same choke
  point that already strips zone coordinates. `list_trips` filters the set;
  `where_at`/timeline tools return `no trip with tripId …` for a hidden id.
- **Recommended:** ledger is authoritative, MCP filters against it — keeps
  `just replay` pure (no visibility bookkeeping in the rebuild).
- Alternative: a replay post-step re-stamps `t.visibility` onto `:Trip` nodes so
  MCP can filter in Cypher (`WHERE coalesce(t.visibility,'visible') <> 'hidden'`).
  Fewer live ledger reads, but couples replay to visibility — reject unless MCP
  read latency demands it.

## Step 5 — The button (web only, zero Swift) (~0.5 day)

Add **"Unpublish"** next to "Re-publish" in owner mode
([`OwnerMode.tsx`](../web/src/components/OwnerMode.tsx)) — `DELETE
${apiBase}/v1/trips/${tripId}` with the owner bearer, behind an in-page confirm
dialog ("Unpublish this trip?"; the Blog tab's web view answers a native
`window.confirm` with Cancel). It surfaces in the in-app Blog tab automatically
(§4.7), like every other owner control.

Once hidden, the trip's URL fails to load, and the Blog tab opens that URL
for the active trip, so the way back is on the failed page itself. On a
`trips/<id>` path the load-error screen
([`TripLoadError.tsx`](../web/src/components/TripLoadError.tsx)) carries the
owner gear and, for an owner with a token stored, Re-publish. After the `202`
the page loads `data.json` again for up to two minutes and shows the trip as
soon as the publisher has written it; past that it offers Try again, which
looks for another two minutes, and Re-publish, which sends the publish once
more. A visitor sees the same error as for a trip that does not exist.

The homepage, where the Blog tab lands once a trip has ended, offers the same
way back without the trip's address. With a token stored it asks
`GET /v1/trips` and lists the hidden and held trips under the map, each with
Re-publish ([`OwnerTripList.tsx`](../web/src/components/OwnerTripList.tsx)).
Re-publish asks first in both places, since friends do not see the trip and
publishing shows it to them.

## Replay-safety (the property that makes this correct)

Because visibility lives in the ledger overlay and not the event log, `just
replay` rebuilds the graph from the archive and the hidden trips **stay hidden** —
identical reasoning to privacy zones surviving replay. Nothing about the takedown
depends on mutating the archive or the graph, so both invariants hold.

## Deleting and erasing a trip

`trip_delete` removes a trip from the graph, the pages, the atlas and MCP, and
the API offers no way back: publishing a deleted trip answers `410 this trip
was deleted`. The owner sends it once the trip has ended, after a confirmation
that names the trip:

| Where | How |
|---|---|
| The app's Outbox | **Delete trip…** in the menu of the trip's section |
| The trip's page | **Delete trip…** in the gear |
| The page a hidden trip shows | **Delete trip…** |
| The homepage's list of hidden trips | **Delete…** |

The archive, the uploaded originals and the ledger rows stay, so the owner can
restore a trip by hand:

1. Delete the trip's archived `trip_delete` objects from the archive bucket.
   The ledger row `EV#<eventId>/META` of each names its key as `s3EventKey`.
2. Remove `deletedAt` from the ledger row `TRIP#<id>/STATE`.
3. Run `just replay --trip <id> --reset`, which rebuilds the trip in the graph.
   As in a graph rebuild, stays come back only if Flink runs during the
   replay ([GETTING_STARTED.md](GETTING_STARTED.md) §18.4).
4. Send `POST /v1/trips/<id>/publish`, which clears `visibility: hidden` and
   publishes the page.

The `trip_delete` stays in Kafka until the topic's retention ends. If it is
delivered to the graph-writer again, it is already graphed: the graph-writer
forwards it without writing the tombstone again, and the restored trip keeps
its page.

A phone that knows of the deletion keeps the trip marked deleted after a
restore, and sends none of its events
([app/README.md](../app/README.md#a-trip-marked-deleted)):

| Phone | What it still holds of the trip |
|---|---|
| Deleted the trip | Only events saved into the trip afterwards. Its other copies went when the server accepted the `trip_delete`, and those it had never sent reached no archive, so they are lost |
| Learned of the deletion from `GET /v1/trips/<id>` | The events it had, listed under "Trip deleted" in its Outbox. If the trip was under way, the phone ended it without sending `trip_end`, so the restored trip has no end |

On both phones the bot's replies to the trip's questions have left the Inbox.
They come back only if the app is installed anew within 30 days, the time the
server keeps a reply.

The page comes down when the live-publisher receives the `trip_delete` from
`wos.graphed.v1`. The graph-writer forwards it before it writes its batch,
after writing the tombstone to the ledger again, and the takedown reads only
the ledger, so the page, its `trips/index.json` entry and its atlas entry come
down while AuraDB is paused or unreachable too. The removal from the graph
fails meanwhile: after a few retries Lambda records the batch in the
dead-letter queue `wos-events-dlt` and moves past it. The tombstone hides the
trip from MCP, and a replay that covers the `trip_delete` removes it from the
graph once the graph is back ([GETTING_STARTED.md](GETTING_STARTED.md) §18.5).

The live-publisher clears a deleted trip from CloudFront with the caller
reference `trip-delete-<id>`. Each retry of a failed batch forwards the
`trip_delete` again, and CloudFront answers the repeated request with the
first invalidation. A second delete of a restored trip reuses that reference
too, and gets the first invalidation instead of a new one. After such a
delete, invalidate the trip by hand, with the `DistributionId` output of
`WosWebStack`:

```bash
aws cloudfront create-invalidation --distribution-id <DistributionId> --paths '/trips/<id>/*'
```

Erasing a trip (a real right-to-be-forgotten ask) is a different act: a
break-glass CLI, sketched here as `just purge-trip <id>`, that scrubs the S3
archive, assets, graph, and ledger together and **knowingly breaks replay
determinism for that trip**. It stays laptop-only, guarded, and off the normal
product path. Do not fold destructive erase into the phone button; conflating
"hide" and "destroy" is how accidents happen.

## Tests (TDD — failing test first, per PRD §15)

- `401`/`403` auth on `DELETE`; owner `DELETE` sets `visibility: 'hidden'`.
- Hide deletes `trips/<id>/*` and issues one wildcard invalidation.
- **Publisher refuses hidden** — replay a hidden trip → zero web writes
  (idempotency/duplicate-delivery test).
- MCP `list_trips` excludes hidden; a hidden tripId 404s in trip tools.
- Un-hide (`POST …/publish`) clears the flag and republishes.
- Replay preserves hidden (integration test against the Neo4j testcontainer +
  ledger overlay).

## Effort & sequencing

| Piece                       | Scope                                                             | Est.        |
| --------------------------- | ---------------------------------------------------------------- | ----------- |
| Visibility flag + `DELETE`  | ledger write, owner guard, un-hide via publish endpoint          | ~0.5 day    |
| Web enforcement             | S3 delete + CloudFront invalidation + IAM                        | ~1 day      |
| Publisher guard             | `publishTrip` visibility check; both λs honor it; dup-delivery test | ~0.5 day |
| MCP filter                  | ledger hidden-set read + scrub-layer exclusion                   | ~0.5–1 day  |
| Owner-mode button           | web only; Blog tab for free                                      | ~0.5 day    |
| **Total**                   | hide-not-delete overlay + enforcement on all three friend surfaces | **~3–3.5 days** |

## Open decisions (resolved 2026-07-06 — see the Status header)

1. **Missing vs. tombstone page** — does a hidden trip's URL fail like a missing
   one, or render "this trip was unpublished"? (Lean: fail like a missing one; a
   tombstone page leaks that the trip existed.)
2. **Hiding a *live* trip** — does `DELETE` on an active trip also stop the live
   stream / emit `trip_end`, or just hide the page while capture continues?
3. **Granularity** — whole-trip only for v1, or per-event hide (a friend asks to
   be cut from one photo)? (Lean: whole-trip; per-event is a bigger overlay.)
4. **Retention** — hidden trips stay in the archive forever (default,
   re-publishable) vs. offering the `purge-trip` erase above.

## What does not change

- S3 stays the **permanent archive** and the graph still rebuilds via `just
  replay` — takedown never mutates either; it's an overlay, like zones.
- `/v1/produce` and the v0.1.0 wire contract are untouched; this adds owner-only
  trip-admin routes only.
- Friend-facing surfaces still never expose device metadata or privacy-zone
  coordinates — hiding a whole trip is the same withholding principle, one level
  up.

<!-- PRD refs: §4.6 privacy zones (overlay model) · §5.1 stacks · §7.3 MCP scrub · §9.2/§9.3 publish · §15 coverage gates · §16.1 cost table -->
