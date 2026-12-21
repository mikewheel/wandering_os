# Auth: identity-provider migration plan

**Status: proposed, not scheduled (2026-07-05).** A plan for *if/when* we outgrow
bearer tokens — not a commitment. Today's scheme is deliberately small and
correctly sized (see [§ Why bearer tokens today](#why-bearer-tokens-today)); this
document scopes the **1-week slice** that adds a real login + MFA to the iOS app
and web without boiling the ocean, and spells out what the MCP and bot paths
would take afterward.

The concrete trigger to revisit this: more than a handful of friends,
self-service onboarding, multi-tenant (multiple owners with separate data), or
wanting a real login screen + MFA/Face ID on the app badly enough to justify it.

## Why bearer tokens today

The current model is a self-minted bearer scheme, not an IdP — and that is a fit,
not a shortcut:

- The user population is **one owner + a few trusted friends, hand-managed**. An
  IdP is built for scale, self-service signup, and federation we don't need.
- It is **~50 lines of tested code** ([`tokens.ts`](../../services/shared/src/tokens.ts))
  with **no runtime dependency** on an external auth service being up.
- **Stateless**: each request is a constant-time hash check against the SSM
  allowlist `/wos/tokens`; no session store, no refresh dance.
- Security is appropriate: hashes at rest, raw tokens never stored (except the one
  machine credential in Secrets Manager, IAM-scoped), constant-time compare.
- It **meets MCP clients where they are** — the `?token=` fallback exists because
  many MCP clients are headless config files, not browsers.

What we have already added in-place, without an IdP, to close the management gap:

- `just list-tokens` — the single pane of glass (label, role, hash prefix, expiry,
  active/expired). Hashes only; raw tokens are never shown.
- `just revoke-token` — delete by label or hash prefix; refuses to drop the last
  owner token without `--force`.
- `just mint-token --ttl 30d | --expires <iso>` — optional self-expiry, enforced by
  `verifyToken`.

An IdP is worth it only when the value of real accounts/SSO/MFA beats the cost of
the migration and the new always-on dependency. This plan is that migration.

## The model shift

```
 TODAY
   client ── static bearer ──▶ API λ ── sha256 ──▶ /wos/tokens allowlist (SSM)
                                          │
                                    role read off the matched entry

 AFTER
   client ── OIDC login ──▶ JWT ──▶ API GW authorizer (validates sig/exp/aud)
                                          │
                              role from the cognito:groups claim
                                          │
                                    λ trusts the injected claims
```

During migration the API Gateway authorizer **dual-accepts**: a valid Cognito JWT
*or* a legacy hashed bearer. That is what lets the slice ship without a flag day —
the app already in the field keeps working until it updates.

## Step 1 — Cognito (new CDK stack, ~0.5–1 day)

One stack per [PRD §5.1] convention, tagged, with a §16.1 cost-table entry
(Cognito is ≈ $0 at this scale but is an always-on resource, which the synth test
enforces).

- **User Pool** with groups `owner` and `friend` → the `cognito:groups` claim
  becomes the role. MFA (TOTP) optional or required. Optionally add **Sign in with
  Apple** as a federated IdP — cheap, and excellent iOS UX.
- **App clients:**
  - *iOS* — public client, Authorization Code + **PKCE**, no secret, redirect
    `wos://auth`.
  - *Web* — public SPA client, Auth Code + PKCE, redirect to the site origin.
  - *Bot* — confidential client, **client-credentials** grant, scope `wos/produce`
    (phase 2; replaces the raw Secrets Manager token).
- Hosted-UI domain `auth.<domain>`; a resource server exposing `wos/produce` etc.

## Step 2 — API Gateway + Lambda (~1–1.5 days)

- Replace the per-λ bearer check with a **custom Lambda authorizer** on
  `/v1/produce`, `/v1/consume`, `/v1/privacy-zones`
  ([`api-stack.ts`](../../infra/lib/api-stack.ts)). Custom rather than the built-in
  JWT authorizer **specifically so it can dual-accept**: valid Cognito JWT → allow;
  else fall back to the legacy hashed-bearer check against `/wos/tokens`.
- In the handlers, role now comes from the authorizer context (`cognito:groups`),
  not `verifyToken`'s return ([`produce.ts`](../../services/api/src/produce.ts)).
  `loadTokensFromSsm` ([`auth.ts`](../../services/api/src/auth.ts)) stays only for the
  legacy fallback, deleted when the window closes.
- Rewrite the 401/403 tests for both paths (coverage gates are CI-blocking,
  [PRD §15]).

## Step 3 — iOS login flow (~2–4 days, the bulk)

Integrate **MSAL** or **Amplify Auth** — a new dependency, which the Swift
convention says to raise explicitly ("no new deps unasked"). Replace "paste a
bearer into Settings" with a hosted-UI login:

```
1. App launch, no session → ASWebAuthenticationSession opens the Cognito Hosted UI
2. User signs in (password / Face ID / Sign in with Apple) + MFA challenge
3. Redirect wos://auth?code=… → app exchanges code + PKCE for id/access/refresh
4. Tokens → Keychain (NOT UserDefaults). Access token rides the produce call as Bearer
5. On expiry → silent refresh from the refresh token; re-prompt only if that fails
```

**The one real gotcha — offline queue.** The app queues events offline
([`LocationStreamEngine.swift`](../../app/BasicEventProducer/Features/Location/LocationStreamEngine.swift)
and the Outbox). A queued event may flush *after* the access token has expired, so
the send path must **refresh-then-flush**, and on refresh failure **hold the queue**
(never drop events) until the user re-authenticates. This is the piece to get right;
everything else is standard OIDC.

## Step 4 — Web login flow (~1–2 days)

Owner mode today is paste-token → `localStorage['wos.ownerToken']`
([`OwnerMode.tsx`](../../web/src/components/OwnerMode.tsx)). Replace with an Amplify
Auth hosted-UI redirect:

```
1. "Unlock owner mode" → redirect to Cognito Hosted UI (+ MFA)
2. Redirect back with code → exchange for JWT (PKCE); keep in memory + refresh
3. Owner-only calls (gap-fill notes) send the JWT
```

**Published trip pages stay 100 % public — no login, unchanged.** Only the
owner-write surface gains the IdP.

## Step 5 — MCP: what login looks like (phase 2)

This is where an IdP fits *worst*, so be deliberate. Two options:

- **Option A — full MCP OAuth (the "proper" way).** MCP's spec supports OAuth 2.1
  over Streamable HTTP with Authorization-Server Metadata + Dynamic Client
  Registration. Cognito can be the AS; a compliant client (e.g. Claude Desktop)
  pops a browser, logs in with MFA, and receives a scoped token. Real work, and it
  depends on each client supporting the flow.
- **Option B — keep a friend credential (recommended for now).** Friends keep a
  bearer (legacy hashed token, or a long-lived Cognito-issued one), still accepted
  via header or `?token=` ([`handler.ts`](../../services/mcp/src/handler.ts)). The
  Function URL stays `authType: NONE`.

Why defer: many MCP clients are **headless config files** — that is why `?token=`
exists — and **MFA has no natural home without an interactive browser**. So "MFA
everywhere" genuinely does not reach MCP cleanly. Ship Option B in the slice;
schedule Option A if/when the clients you care about support it.

## Step 6 — Bot / responder (phase 2, ~0.5–1 day)

Swap the raw owner token in Secrets Manager
([`bot-stack.ts`](../../infra/lib/bot-stack.ts)) for a **client-credentials** grant:
the λ authenticates to Cognito's token endpoint (client id/secret still in Secrets
Manager), gets a short-lived JWT, and presents it to `/v1/produce`. Cleaner than a
static credential, but not required for the iOS slice.

## Effort & sequencing

| Phase          | Scope                                                                                          | Est.     |
| -------------- | ---------------------------------------------------------------------------------------------- | -------- |
| **1-week slice** | Cognito pool + iOS login + web login + dual-auth Lambda authorizer; MCP on Option B; bot as-is | ~1 week  |
| Phase 2        | Bot client-credentials, retire legacy bearer + `mint-token`, full MCP OAuth                     | ~1 week  |

**Out of scope for the slice, intentionally:** MCP OAuth, bot migration, and
killing the SSM allowlist. The dual-auth authorizer is what makes phase 1 shippable
without a flag day.

## Open decisions (needed before writing code)

1. **Cognito vs Entra ID.** Cognito is the low-friction pick — AWS-native, native
   HTTP-API integration, ≈ $0. Entra only if the owner lives in a Microsoft/365
   world and wants to federate an existing tenant.
2. **MFA required or optional** at launch?
3. **iOS SDK** — MSAL vs Amplify (lean Amplify for Cognito-native Swift support).
4. **Sign in with Apple** — include it? (Cheap, great iOS UX.)

## What does *not* change

- `/v1/produce` still accepts the v0.1.0 app payload forever — golden fixtures
  still pass; auth headers are orthogonal to the wire shape.
- Kafka remains the only path from ingest to consumers; S3 the archive; the graph
  rebuilds via `just replay`.
- Friend-facing surfaces still never expose device metadata or privacy-zone
  coordinates.

<!-- PRD refs: §5.1 stacks · §15 coverage gates · §16.1 cost table · §16.8 auth -->
