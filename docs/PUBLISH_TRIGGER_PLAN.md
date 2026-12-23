# Publish: phone-triggered final-pass publish

**Status: implemented (2026-07-06).** Shipped as designed, with the lean
options adopted on the open decisions: **202-only status feedback** (no
endpoint reports a publish in progress — `live.json` already carries
`lastEventAt`; `GET /v1/trips/{tripId}` returns the trip's ledger state, such
as whether it is hidden or held, and nothing of a publish), a **simple
per-trip cooldown** (30 s, stamped as
`publishTriggeredAt` on the ledger `TRIP#<id>/STATE` item — no single-flight
lock; bypassed when the trip is hidden or held, since publish doubles as the
un-hide verb and as the release of a held trip, and must always clear the flag
and invoke), and the §9.3 "Publish while live" switch kept **separate**: it
travels in `trip_start.meta`, and the publishers read the hold from the ledger.
The publish POST doubles as the un-hide verb for
[unpublish/takedown](./UNPUBLISH_PLAN.md), which shipped in the same PR on
the same owner-only trips surface (`services/api/src/trips.ts`).

## What already works (and why this is small)

Publishing is mostly automatic and already phone-native:

- **Live publishing** — `trip_start` from the app makes the trip live; the
  live-publisher λ ([`live-publisher/src/live.ts`](../services/live-publisher/src/live.ts))
  regenerates `data.json`/`live.json` every ~45 s while live, and flips to
  `archived` the instant `trip_end` lands. No laptop.
- **Gap-fill notes** — owner mode posts backdated notes from the in-app Blog tab
  ([`web/src/lib/owner.ts`](../web/src/lib/owner.ts)). No laptop.

The **only** publish step still tied to a laptop is the **final pass**:
`just publish --trip <id>` → the publisher λ
([`publisher/src/handler.ts`](../services/publisher/src/handler.ts)), which pulls
the definitive copy from the graph (S3-archive fallback), **re-encodes photos to
web resolution + strips EXIF** (iPhone JPEGs embed GPS + serials), and re-applies
the current privacy-zone scrub. You run it once at trip end for the clean
archival render, or after editing a zone. This plan gives that button a home on
the phone.

## The shape

The heavy re-encode is minutes of `sharp` work — it must not run inside the
29 s API Gateway sync window. So the API just **authorizes and fans out** to the
publisher λ we already deploy:

```
 phone (Blog tab / owner mode)
     │  POST /v1/trips/<id>/publish   Authorization: Bearer <owner>
     ▼
 HttpApi ── TripsFn (new, owner-only) ── verifyToken.role === 'owner'
     │                                   else 401/403  (mirrors zones.ts)
     │  lambda:InvokeFunction  type=Event  {"tripId":"<id>"}
     ▼
 PublisherFn (existing, 5-min timeout, sharp) ── publishTrip() ──▶ blog bucket
     ▲
     └── the exact same core `just publish` invokes from the CLI
 202 Accepted returned immediately; the page refreshes on the next poll
```

## Step 1 — TripsFn handler (~0.5 day)

New owner-only handler `services/api/src/trips.ts` (shipped 2026-07-06),
modelled on [`zones.ts`](../services/api/src/zones.ts) (the reference owner-only
route):

```ts
const token = verifyToken(bearerFrom(event.headers ?? {}), await deps.loadTokens())
if (!token) return error(401, 'missing or invalid bearer token')
if (token.role !== 'owner') return error(403, 'publishing is owner-only')
// POST /v1/trips/{tripId}/publish
await deps.invokePublisher(tripId)     // InvocationType: 'Event' (async)
return json(202, { tripId, status: 'publishing' })
```

- `tripId` comes from the path parameter; validate it's a known trip (cheap
  ledger `GetItem` on `TRIP#<id>/STATE`) so a typo is a `404`, not a silent
  no-op invoke.
- Idempotent by construction — the final pass is an overwrite, so a double-tap is
  harmless. A short per-trip debounce (reject a re-invoke within N seconds) keeps
  a jittery button from fanning out redundant `sharp` runs.

## Step 2 — Wire the route + cross-stack invoke (~0.5 day)

[`infra/lib/api-stack.ts`](../infra/lib/api-stack.ts): add `TripsFn` next to the
existing per-route λs and register the route:

```ts
this.httpApi.addRoutes({
  path: '/v1/trips/{tripId}/publish',
  methods: [apigwv2.HttpMethod.POST],
  integration: new HttpLambdaIntegration('TripsPublishIntegration', tripsFn),
})
```

`TripsFn` must invoke `WebStack.publisherFn`. That's a new (acyclic) **Api →
Web** dependency: WebStack already depends on core/bus/graph/mcp/dns, never on
Api, so passing the publisher function into `ApiStackProps` and calling
`props.web.publisherFn.grantInvoke(tripsFn)` (+ its name as env) is safe; only
the `bin/` construction order needs Web before Api.

- **Alternative if we'd rather not couple the stacks:** publish a tiny
  `{tripId}` message to an SNS topic the publisher subscribes to. More moving
  parts; recommended only if the cross-stack ref becomes awkward.
- Grant is `lambda:InvokeFunction` on exactly the publisher ARN — least
  privilege, no wildcard.

## Step 3 — The button (web only, zero Swift) (~0.5 day)

The in-app Blog tab is the published page in a WKWebView with the owner token
adopted from `?token=` (§4.7). So the control lives in web owner mode
([`web/src/components/OwnerMode.tsx`](../web/src/components/OwnerMode.tsx)) and
appears on the phone for free — exactly how gap-fill already works:

- Add a **"Re-publish"** action to the owner toolbar. It POSTs to
  `${apiBase}/v1/trips/${tripId}/publish` with the stored owner bearer (the same
  `apiBase` + token plumbing `owner.ts` already uses for `/v1/produce`).
- Show a transient "Publishing… page refreshes shortly" state; the existing live
  poll picks up the new `data.json` within the cache TTL. No new polling code.

## Tests (TDD — failing test first, per PRD §15)

- `401` no token · `403` friend token · `202` owner token → asserts the
  publisher was invoked once with `{tripId}` (injected `invokePublisher` spy).
- Unknown `tripId` → `404` (no invoke).
- Debounce: second call inside the window → `202`/`429` without a second invoke.
- Coverage gates are CI-blocking; `TripsFn` ships with these before handler
  logic, same discipline as every other route.

## Effort & sequencing

| Piece                         | Scope                                                          | Est.      |
| ----------------------------- | ------------------------------------------------------------- | --------- |
| TripsFn handler + tests       | owner-only guard, path parse, async invoke, debounce          | ~0.5 day  |
| CDK route + cross-stack grant | `addRoutes`, `grantInvoke`, `bin/` ordering, synth green      | ~0.5 day  |
| Owner-mode button             | web only; surfaces in the Blog tab automatically              | ~0.5 day  |
| **Total**                     | one thin owner-only endpoint over the publisher we already run | **~1.5 days** |

## Open decisions (resolved 2026-07-06 — see the Status header)

1. **Status feedback** — is 202 + "watch the page refresh" enough, or do we want
   a `GET /v1/trips/{tripId}` that reports last-published time? (Lean: 202 only
   for v1; `live.json` already carries `lastEventAt`.)
2. **Debounce vs. queue** — simple per-trip cooldown, or a real single-flight
   lock in the ledger? (Lean: cooldown; the final pass is idempotent anyway.)
3. **"Publish while live" toggle** (PRD §9.3) — fold a settings flag that
   pauses the live-publisher into this same trips surface, or keep it separate?
   (Lean: separate; it's a consumer-side switch, not an owner-write. Built that
   way, with this route's POST releasing a held trip.)

## What does not change

- `/v1/produce` still accepts the v0.1.0 payload forever — this adds a route, it
  doesn't touch the wire contract or the golden fixtures.
- Kafka stays the only ingest→consumer path; S3 the permanent archive; the graph
  rebuilds via `just replay`. Publishing is a *read* of that data, unchanged.
- The final pass is the same `publishTrip` core the CLI runs — one code path,
  two triggers (CLI + phone).
- Friend-facing surfaces still never expose device metadata or privacy-zone
  coordinates; this endpoint is owner-only.

<!-- PRD refs: §5.1 stacks · §9.2 final-pass publish · §9.3 live publish/TTLs · §15 coverage gates · §16.1 cost table -->
