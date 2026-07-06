# Security and identity model

This document is the threat-model reference for Wandering OS: every human and
machine identity in the system, where each credential lives, who can read it,
and how it rotates. Wandering OS deliberately has no login provider — access
control is a small self-minted bearer-token scheme (about 50 tested lines)
plus AWS IAM for everything machine-to-machine. If you are assessing the
system, start with the identity inventory, then the token system, then the
threat list at the end.

Everything here describes the live deployment in AWS account `458443189947`
(region `us-east-1`) as of July 2026. One honesty note up front: the platform
is deployed and serving traffic, but no real trip has been published yet and
the bot responder Lambda has never run in production — flows involving them
are integration-tested, not production-proven, and are marked as such below.

## 1. Identity inventory

![Identity inventory: humans, deploy role, Lambda roles, and secrets](diagrams/iam-identities.svg)

Diagram index, sources, and editable Lucid versions: [docs/diagrams](diagrams/README.md)

### Humans

There is exactly one human identity: the operator. His AWS profile
`wandering_os` assumes `OrganizationAccountAccessRole` into account
`458443189947`; [`bootstrap/_common.sh`](../bootstrap/_common.sh) defaults the
profile and refuses to run against any other account. With these credentials
he runs `just mint-token`, `just list-tokens`, `just revoke-token`, and the
one-time `just bootstrap-*` scripts that fill secrets. His personal owner
token (see section 2) lives in his password manager, on his iPhone, in his
browser, and in the GitHub repository secret `WOS_OWNER_TOKEN`.

### The deploy identity: GitHub OIDC

Deploys carry no long-lived AWS keys. GitHub Actions authenticates with OIDC
(OpenID Connect: the workflow presents a short-lived signed identity token,
and AWS exchanges it for temporary credentials). The
[`WosCiStack`](../infra/lib/ci-stack.ts) creates the OIDC provider and an IAM
role named `wos-github-deploy` with a one-hour maximum session.

The trust policy is exact, not wildcarded. A workflow can assume the role only
if its audience claim is `sts.amazonaws.com` and its subject claim is one of:

- `repo:mikewheel/basic_event_producer_ios:ref:refs/heads/main`
- `repo:mikewheel/basic_event_producer_ios:environment:prod`

(Two subjects because a job bound to a GitHub environment presents
`environment:prod` as its subject instead of the branch ref.) No fork, no
other branch, and no other repository can assume it.

Since July 2026 the role is exercised only on demand. Merging to `main` runs
the test workflows (`app-ci.yml`, `backend-ci.yml`, `web-ci.yml`,
`flink-ci.yml`) and deploys nothing; a deploy happens when the operator
dispatches `backend-deploy.yml`, `web-deploy.yml`, or `flink-deploy.yml`
against `main` (GitHub's `workflow_dispatch` trigger — the "Run workflow"
button, or `gh workflow run backend-deploy.yml --ref main`). The trust policy
needed no change: a dispatched run on `main` still presents the
`refs/heads/main` subject and the `prod` environment. For an assessor this
means two things: a merge never touches the AWS account by itself, and the
deployed account can lag `main` — merged code is not running code until the
next deploy is dispatched.

The role's own permissions are deliberately thin — CloudFormation does the
real resource work through the standard `cdk-*` bootstrap roles:

| Grant | Why |
|---|---|
| `sts:AssumeRole` on `arn:aws:iam::<account>:role/cdk-*` | Hand off to CDK's deploy roles |
| `ssm:GetParameter` on `/wos/kafka/bootstrap` | Re-pass the Kafka broker address as deploy context |
| `dynamodb:GetItem`, `dynamodb:DeleteItem` on the ledger table | The post-deploy smoke test polls and cleans one ledger row |
| S3 put/delete/list/get + `cloudfront:CreateInvalidation` | Sync the blog and artifacts buckets, invalidate the CDN cache |

### Lambda execution roles

Each Lambda function (serverless AWS compute) has its own execution role,
granted only what its handler touches:

| Function | Role can reach |
|---|---|
| ProduceFn | read `/wos/tokens`; read `ConfluentSecret`; write assets bucket; read/write ledger table |
| ConsumeFn | read `/wos/tokens`; read inbox table |
| ZonesFn | read `/wos/tokens`; read/write zones table |
| HealthFn | nothing beyond CloudWatch logs |
| ArchiverFn | read `ConfluentSecret` (event source auth); write archive bucket; stamp ledger rows; dead-letter to SQS `wos-events-dlt` |
| GraphWriterFn | read `ConfluentSecret`; read `AuraSecret`; read/write ledger rows (trip state + `graphedAt` stamps); dead-letter to SQS `wos-events-dlt` |
| LivePublisherFn | read `ConfluentSecret`; read `AuraSecret`; read/write ledger; read archive + assets buckets; read zones table; read/write blog bucket; dead-letter to SQS `wos-events-dlt` |
| PublisherFn | read `AuraSecret`; read archive + assets buckets; read zones table; write blog bucket |
| ResponderFn | read `ConfluentSecret` (event source auth); read `AuraSecret`, `AnthropicApiKey`, `OwnerToken` secrets; read/write inbox table; read zones table; read assets bucket; dead-letter to SQS `wos-events-dlt` (calls `POST /v1/produce` over HTTPS as a bearer-token client, not via IAM) |
| McpFn | read `/wos/tokens`; read `AuraSecret` + `OriginVerify` secrets; read zones table; sign 15-minute S3 GET URLs for the assets bucket |

One machine identity here is not a Lambda: the Flink application
`wos-stream-intelligence` (Amazon Managed Service for Apache Flink — the paid
stream job that runs only during live trips) has its own execution role,
defined in [`infra/lib/flink-stack.ts`](../infra/lib/flink-stack.ts). It can
read the artifacts bucket (where its JAR lives), read `ConfluentSecret`, and
write its own log group — nothing else. Since July 2026 the job fetches the
Kafka credentials from `ConfluentSecret` at startup under this role; its
application properties carry only the secret's ARN, never the values. (The
live application still runs the older, value-carrying shape until the next
deploys are dispatched — see the footnote under Machine credentials.)

### Machine credentials

All machine secrets live in AWS Secrets Manager (the paid AWS secret store).
CDK creates each secret as a placeholder; the operator fills the real values
afterward with [`bootstrap/put-secrets.sh`](../bootstrap/put-secrets.sh) or
[`bootstrap/set-responder-token.sh`](../bootstrap/set-responder-token.sh).
Nothing secret is in the repository or in CDK context.

The load-bearing design decision (PR #37): Lambda environment variables carry
secret **ARNs**, never secret values.
[`services/shared/src/secrets.ts`](../services/shared/src/secrets.ts) resolves
the ARN at cold start (the first invocation of a fresh container) and caches
the value for five minutes. So for most credentials, **rotation is a single
secret write** — no redeploy — and new containers pick up the new value as
they naturally recycle. The two exceptions are noted in the table.

| Credential | Lives in | Read by | Rotation |
|---|---|---|---|
| Confluent Cloud API key (`{username, password}`) | `ConfluentSecret` ([`WosBusStack`](../infra/lib/bus-stack.ts)) | ProduceFn at cold start; every Kafka event source mapping as `BASIC_AUTH`; the Flink job at startup | Secret write. The Flink job reads the secret only at startup, so rotating during a live trip also takes a `just live-down` / `just live-up` restart. (Until July 2026 the Flink application held its own copy of the values in its properties, which rotation had to update separately) |
| Neo4j AuraDB credentials (`{uri, username, password}`) | `AuraSecret` ([`WosGraphStack`](../infra/lib/graph-stack.ts)) | McpFn, GraphWriterFn, both publishers, ResponderFn — all at cold start | Secret write, no redeploy |
| Anthropic API key (raw string) | `AnthropicApiKey` ([`WosBotStack`](../infra/lib/bot-stack.ts)) | ResponderFn only | Secret write, no redeploy |
| Responder's owner token (raw bearer token; its SHA-256 hash also sits in `/wos/tokens`) | `OwnerToken` ([`WosBotStack`](../infra/lib/bot-stack.ts)) | ResponderFn only | `just bootstrap-responder-token`: mints a fresh token, writes the secret, then **redeploys `WosBotStack` to force cold starts**. The previous hash entry stays valid in `/wos/tokens` until revoked |
| Origin-verify secret (48 chars, generated) | `OriginVerify` ([`WosMcpStack`](../infra/lib/mcp-stack.ts)) | McpFn at cold start; the value is also **baked into the CloudFront distribution config at deploy time** | Requires a `WosWebStack` redeploy — CloudFront cannot resolve a secret at request time. This is the one remaining deploy-time secret embed |

Who can read these secrets: the granted Lambda execution roles above, and
account administrators (the operator profile). The GitHub deploy role has no
direct secret access; it only assumes the `cdk-*` roles.

Two footnotes for a threat modeler:

- The bot presents a full **owner** token because events are the only write
  path — it must go through `POST /v1/produce` like every other producer. No
  human ever sees this token; the bootstrap script pipes it from mint straight
  into Secrets Manager. This flow is integration-tested; the responder has not
  yet run in production.
- Kafka itself is not in AWS: it is Confluent Cloud, hosted on Google Cloud
  (`pkc-619z3.us-east1.gcp.confluent.cloud:9092`). Lambdas reach it over the
  public internet with SASL basic auth using the Confluent key. There is no
  VPC and no private link; the API key is the entire trust boundary for the
  event bus.
- The Flink secret fetch is merged but not yet live: as of the July 6, 2026
  survey the deployed Flink application still carries pre-signup placeholder
  SASL values in its properties, until the next backend and Flink deploys are
  dispatched. This is safe-by-refusal rather than broken: `just live-up`
  detects the placeholder shape and refuses to start the job, so the gap
  cannot produce a running (billing) job that fails to authenticate.

## 2. The bearer-token system, end to end

![Token lifecycle: mint, hash, store, verify, revoke](diagrams/iam-tokens.svg)

Diagram index, sources, and editable Lucid versions: [docs/diagrams](diagrams/README.md)

### Mint, hash, store

The operator runs `just mint-token --role owner|friend --label <name>`
(optionally `--ttl 30d` or `--expires <iso>`). The tool
([`tools/src/mint-token.ts`](../tools/src/mint-token.ts)) generates 32 random
bytes, base64url-encoded — a 43-character token — prints it **exactly once**,
and appends only its SHA-256 hash (plus role, label, and timestamps) to the
AWS Systems Manager (SSM) parameter `/wos/tokens`. The raw token is never
stored anywhere by the platform; if it is lost, you mint a new one.

The parameter is a **plain String parameter, not SecureString and not a
Secrets Manager secret**, and that is deliberate: it holds only hashes, which
are useless to an attacker without the original token, so it is not dangerous
secret material. A standard parameter is free, while every Secrets Manager
secret costs $0.40 per month (PRD §16.8). The one raw token the platform does
store — the responder's — is in Secrets Manager, IAM-scoped to one function.

### Verify

Every authenticated Lambda (produce, consume, zones, MCP) loads the allowlist
through `loadTokensFromSsm`
([`services/api/src/auth.ts`](../services/api/src/auth.ts); the MCP service
carries its own copy), cached five minutes per container. Verification is
[`verifyToken`](../services/shared/src/tokens.ts): hash the presented token,
then compare it against **every** stored entry with `timingSafeEqual`, never
returning early on a match. Uniform work per request keeps the comparison
constant-time, so response timing leaks nothing about how close a guess was.

Expiry fails closed: an entry past its `expiresAt` never matches, and a
*malformed* `expiresAt` counts as expired rather than as valid-forever. Expiry
is checked before the hash compare because it is a property of the stored
entry, not the presented secret, so the ordering leaks nothing.

### What each role unlocks

Tokens carry one of two roles. **Owner** is the write identity (the operator,
his devices, CI, and the bot). **Friend** is a hand-issued read identity for
trusted people.

API routes ([`services/api/src`](../services/api/src)), served at
`https://api.travel.michaelwheeler.ai`:

| Route | Requirement |
|---|---|
| `POST /v1/produce` | owner token (401 missing/invalid, 403 for a valid friend token) |
| `GET /v1/consume` | owner token (header or `?token=`) |
| `GET`/`PUT /v1/privacy-zones` | owner token; `PUT` also honors an `If-Match` version check |
| `GET /v1/health` | none |

MCP tiers (MCP is the Model Context Protocol — a standard that lets AI
assistants call tools over HTTP; the server lives at
`https://travel.michaelwheeler.ai/mcp`):

| Tier | Who | What it gets |
|---|---|---|
| `public` | anonymous, no token (enabled because `mcpPublic: true` in [`infra/cdk.json`](../infra/cdk.json)) | all eight read tools, privacy-scrubbed; image attachment links only |
| `friend` | valid friend token | identical reads to `public`, but individually revocable, expirable, and labeled in logs |
| `owner` | valid owner token | everything above, plus presigned links to **non-image** attachments — raw video/audio files keep embedded GPS and device metadata, so they stay owner-only ([`services/mcp/src/server.ts`](../services/mcp/src/server.ts)) |

One rule worth calling out: a presented-but-invalid token gets a 401 **even
though anonymous access is allowed**. Explicit credentials are explicit
intent; a failed credential never silently downgrades to the public tier
([`services/mcp/src/handler.ts`](../services/mcp/src/handler.ts)).

### List, revoke, and the revocation lag

`just list-tokens` prints label, role, hash prefix, created, expires, and
active/expired status — hashes only, read-only. `just revoke-token --label X`
(or `--hash <prefix>`) removes entries; it refuses to remove the last owner
entry without `--force`, because that would lock the phone, the web owner
mode, CI, and the bot out of `/v1/produce` simultaneously.

Revocation is not instant: every reader caches the allowlist for five minutes
per container, so a revoked token can keep working for up to five minutes.

### Where tokens are typed in

| Surface | Entry point | Stored in |
|---|---|---|
| iOS app | Settings screen, `SecureField("Bearer token (optional)")` ([`SettingsView.swift`](../app/BasicEventProducer/Features/Settings/SettingsView.swift)) | `UserDefaults` key `settings.authToken` — not the iOS Keychain |
| Web viewer owner mode | Gear icon, password field ([`OwnerMode.tsx`](../web/src/components/OwnerMode.tsx)) | browser `localStorage` key `wos.ownerToken` |
| MCP clients | `Authorization: Bearer <token>` header, or `?token=` in the URL for clients that cannot set headers | the client's own config |
| CI smoke test | GitHub repository secret `WOS_OWNER_TOKEN` | GitHub secrets |

The `?token=` query fallback exists because many MCP clients are headless
config files. The trade-off is real: a token passed in a URL can end up in
request logs and shell history.

## 3. Public exposure map

What an anonymous stranger on the internet can reach, by design:

- **The published website** (`https://travel.michaelwheeler.ai`): trip pages,
  `live.json`, `data.json`. No tokens. The S3 buckets behind it are private —
  CloudFront (the CDN) reaches them through Origin Access Control, so there is
  no direct bucket access. Today the site serves only demo fixture data; no
  real trip has been published yet.
- **MCP reads** (`https://travel.michaelwheeler.ai/mcp`): the anonymous
  `public` tier described above. This is a deliberate product decision, not an
  oversight — the same privacy scrubbing applies to every tier.
- **`GET /v1/health`** on the API: unauthenticated liveness check.

Everything else requires an owner token. The controls standing between the
stranger and the system:

1. **WAF rate rule**: AWS WAF (the web firewall attached to CloudFront) blocks
   any IP exceeding 300 requests per 5 minutes on paths starting with `/mcp`.
2. **Origin-verify lock**: the MCP Lambda's Function URL has auth type NONE
   (friends' MCP clients cannot sign AWS requests), but it returns 403 to any
   request not carrying the `x-origin-verify` header that CloudFront injects
   — compared in constant time. Nobody can bypass CloudFront and the WAF by
   calling the Function URL directly.
3. **In-app rate limiter**: a per-token/per-IP fixed-window limiter inside the
   MCP Lambda ([`rate-limit.ts`](../services/mcp/src/rate-limit.ts)). It is an
   off-by-default kill switch (`WOS_RATE_LIMIT_PER_HOUR`, unset in
   production), not metering.
4. **Privacy scrub**: coordinates inside operator-defined privacy zones are
   elided from every friend-facing surface (routes show deliberate gaps);
   friend and public tiers never see device metadata; non-image attachments
   are owner-only.

## 4. Trust boundaries and starter threat list

Read the two diagrams above as four concentric trust zones:

1. **The open internet** — browsers, MCP clients, strangers. Crosses into the
   system only through CloudFront+WAF (website and `/mcp`) or API Gateway
   (`api.` subdomain, which terminates at API Gateway, not CloudFront).
2. **The AWS account** — Lambdas, buckets, tables, secrets. Internal movement
   is IAM-scoped per function. The only inbound non-HTTP path is GitHub
   Actions assuming the deploy role via OIDC.
3. **External SaaS the account trusts outward** — Confluent Cloud (Kafka),
   Neo4j AuraDB, the Anthropic API. Each is reached over TLS with one
   credential from Secrets Manager. Anyone holding those credentials is
   inside that vendor's slice of the system.
4. **The operator's devices** — laptop (AWS admin via
   `OrganizationAccountAccessRole`), iPhone and browser (owner token). These
   hold the most powerful credentials with the least platform-side control.

Starter threats, with what currently mitigates each and what risk remains:

**Stolen phone (owner token on the device).** The token sits in `UserDefaults`
under `settings.authToken`, not in the iOS Keychain, so it is readable from an
unlocked device or an unencrypted backup. Mitigation: revoke it by label with
`just revoke-token`; the thief loses access within the five-minute cache
window. Residual risk: until the operator notices and revokes, the thief has
full owner powers — posting events, reading the bot inbox, and reading or
editing privacy zones (including learning where the hidden zones are).

**Leaked friend token.** Mitigation: the friend tier is read-only and
privacy-scrubbed, so the blast radius is "sees what a trusted friend sees";
tokens can be minted with a TTL and revoked individually; every MCP request
logs the token's role and label. Residual risk: the holder can read the whole
friend-visible graph until revocation or expiry; the `?token=` fallback means
friend tokens can leak through URL logs and chat history; and there is no
per-token rate limit in effect (see Known gaps), so a leaked token can query
as fast as the per-IP WAF rule allows.

**Confluent API key leak.** Mitigation: the key exists only in Secrets
Manager, IAM-scoped to the producing and consuming functions and the Flink
execution role (until July 2026 the Flink application's properties held a
second copy; they now hold only the secret's ARN). Rotation is one secret
write, plus a restart of the Flink job if it happens to be running, because
the job reads the secret only at startup. Residual risk: this is the sharpest
key in the system. A holder bypasses bearer-token auth entirely — they can
produce arbitrary events straight onto `wos.events.v1`, which every consumer
treats as trusted (there is no per-event signing), and can read the topic's
retained history.

**Malicious MCP client.** Mitigation: the toolset is read-only; the
`query_graph` escape hatch rejects write clauses twice (a guard regex, then
the database's own read-only transaction), injects `LIMIT 200` when absent,
and times out at 10 seconds; all results pass the privacy scrub; the WAF rate
rule applies; an invalid token never downgrades to anonymous. Residual risk:
everything the public tier can read is enumerable by design — that is the
accepted posture; a determined client can still burn Lambda and AuraDB
capacity inside the rate limits; and the only record of what was queried is
the Lambda's CloudWatch logs, retained for 30 days.

**Replay of a captured produce request.** Mitigation: every hop is TLS, so
capturing a request requires compromising an endpoint, not the network; and
produce is idempotent on the event ID — an exact replay is detected against
the ledger and answered with `duplicate: true` rather than creating a second
event ([`services/api/src/produce.ts`](../services/api/src/produce.ts)).
Residual risk: idempotency only defuses *exact* replays. A captured request
contains the bearer token itself, and there is no request signing, nonce, or
timestamp binding — whoever holds the token can craft brand-new events until
it is revoked. Token possession is the entire write authority.

## 5. Known gaps

Current, acknowledged weaknesses — none is an accident, all are documented
trade-offs or pending fixes:

- **No per-token rate limits in effect.** The WAF rule is per IP. The
  in-Lambda limiter that can meter per token is disabled by default
  (`WOS_RATE_LIMIT_PER_HOUR` is unset in production), and even when enabled
  its counters live in memory per Lambda container with one shared ceiling
  value — the effective allowance multiplies with concurrency, and no token
  can be given its own quota.
- **No audit log of MCP queries beyond Lambda logs.** Each request logs the
  caller's role and label to CloudWatch, and rejected `query_graph` attempts
  are logged, but there is no structured, queryable audit trail of who read
  what. The window is also finite: since July 2026 every Lambda log group is
  capped at 30-day retention (previously the auto-created groups kept logs
  forever; retention was set directly on the live log groups, and the
  CloudFormation-owned groups with a CI-blocking synth test land with the
  next dispatched backend deploy), so this record expires after a month.
- **The cost-alert SNS topic has no confirmed subscribers** (July 2026
  survey): the $150 billing CloudWatch alarm — the only alarm with an action —
  currently notifies nobody. AWS Budgets emails still reach the operator
  directly. Fix is a re-subscribe plus email confirmation.

The designed successor to the bearer-token scheme — a Cognito-based identity
provider with real logins and MFA — is written up in
[docs/AUTH_IDP_PLAN.md](AUTH_IDP_PLAN.md). It is proposed and explicitly not
scheduled; the trigger to revisit it is more than a handful of friends,
self-service onboarding, or multi-tenancy.

## Where to look next

- [`services/shared/src/tokens.ts`](../services/shared/src/tokens.ts) — the
  entire token core; start here to verify any claim in section 2.
- [`infra/lib/ci-stack.ts`](../infra/lib/ci-stack.ts) — the deploy role's
  trust and grants, verbatim.
- [docs/GETTING_STARTED.md](GETTING_STARTED.md) — the bootstrap sequence that
  creates and fills every credential above.
- [docs/AUTH_IDP_PLAN.md](AUTH_IDP_PLAN.md) — why bearer tokens today, and the
  migration plan if that changes.
- PRD §16.8 — the original security-posture requirements this implements.
