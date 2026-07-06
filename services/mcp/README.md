# Wandering OS MCP server

Ask an AI about Mike's trips: where he is, what he saw, where he lingered.
This is a read-only [MCP](https://modelcontextprotocol.io) server — MCP (Model
Context Protocol) is the open standard that lets AI clients such as Claude
Code and Claude Desktop call external tools — sitting over the travel graph
that the Wandering OS capture pipeline builds. You bring your own AI client;
this server brings the evidence.

The first half of this page is for friends who want to connect and ask. The
second half, [Inside the server](#inside-the-server), is for anyone building
or operating it.

## Connect (Claude Code)

No sign-up, no token — the trip data is public on purpose:

```sh
claude mcp add --transport http wandering-os https://travel.michaelwheeler.ai/mcp
```

Any streamable-HTTP MCP client works the same way (Claude Desktop custom
connectors, and so on) — this is a standard stateless MCP endpoint.

### Friend tokens (the trusted tier)

Anonymous callers and friends see exactly the same data today. A friend token
marks you as a trusted caller — the tier that future features (comments, and
whatever comes after) will hang off. If Mike gave you one:

```sh
claude mcp add --transport http wandering-os https://travel.michaelwheeler.ai/mcp \
  --header "Authorization: Bearer <your-token>"
```

**Client can't send headers?** Append the token to the URL instead:
`https://travel.michaelwheeler.ai/mcp?token=<your-token>`

### Owner token

The owner tier unlocks one extra thing: download links for **non-image**
attachments (video and audio). Photos are re-encoded on capture, which strips
their embedded metadata; raw video and audio are not, so their files still
carry GPS and device details inside — everyone else gets image links only.

## Slash-command prompts (start here)

No blank page: the top prompts ship as MCP prompt templates, so they appear
as slash-commands in your client.

| Prompt | What it does |
|---|---|
| `where-is-mike-now` | Live position from the current trip head — staleness and all |
| `latest-capture` | The latest thing Mike saw, shown if possible |
| `sixty-second-recap` | The whole trip in one tight paragraph |
| `best-photo-of-day` | Picks the day's best photo and defends the choice |
| `nature-documentary` | Narrates a day like a documentary. Mike is the wildlife |
| `noir-detective` | Reconstructs an afternoon strictly from the evidence |
| `longest-dwell` | Where he lingered longest, and what he captured there |
| `quiz-me` | Caption → guess the neighborhood. Three rounds, scored |

Or ask in plain words: *"Where was Mike Tuesday afternoon and what did he
see?"*

## Ground rules

- Read-only, twice over: writes are rejected by the app **and** by the
  database's read-only transaction.
- Privacy zones apply to every tier, tokened or not: locations captured
  inside them are never shown. Notes from inside a zone keep their words but
  lose their coordinates, and gaps in routes are deliberate.
- Attachment links expire after 15 minutes; ask again for fresh ones.
- Tokens are optional: every tool is open without one. A token only marks
  your tier (friend/owner) — it never gates the read toolset.
- Rate limits apply: the endpoint is capped at 300 requests per 5 minutes
  per IP address.

---

## Inside the server

The rest of this page describes how the server works. In one paragraph: it is
a single AWS Lambda function (Amazon's run-code-on-demand compute) behind the
same CloudFront distribution (Amazon's CDN) that serves the trip blog. It
reads the Neo4j graph database that the pipeline's graph-writer maintains,
passes every answer through a privacy scrub, and speaks stateless MCP over
plain HTTPS. It writes to nothing.

![How AI clients reach the trip graph through the MCP server](../../docs/diagrams/ai-mcp.svg)

Diagram index, sources, and editable Lucid versions: [docs/diagrams](../../docs/diagrams/README.md)

**Consumes:** HTTPS POST requests at `/mcp` on the shared CloudFront
distribution; the Neo4j graph (read-only, through
[services/shared/src/graph.ts](../shared/src/graph.ts)); the privacy-zones
row in DynamoDB (Amazon's key-value database); the token allowlist in SSM
Parameter Store (Amazon's configuration store, parameter `/wos/tokens`); and
the S3 assets bucket, for which it mints time-limited download links.

**Produces:** scrubbed JSON tool results, two MCP resources, and eight MCP
prompts. Nothing else — no writes, no events, no side effects.

**Build, test, run:** see [Running and testing](#running-and-testing) below.

### The eight tools

Every tool returns pretty-printed JSON in an MCP text block, already
privacy-scrubbed. Errors come back as plain messages such as
`no trip with tripId x — try list_trips`. All eight are available to every
tier, anonymous included; the only role-gated behavior lives inside
`get_event` (see [Access tiers](#access-tiers)).

| Tool | Arguments | What it answers | Example question |
|---|---|---|---|
| `list_trips` | none | Every trip: name, dates, event count, distance, and whether one is live right now | "What trips are there — is one happening now?" |
| `get_trip` | `tripId` | One trip's metadata, total distance, per-label event counts, and day-by-day totals | "How far did this trip go, and how many photos are in it?" |
| `get_route` | `tripId`, `maxPoints` (2–10000, default 500) | The trip track as a GeoJSON `LineString` (a standard JSON format for map geometry), downsampled; privacy-zone segments elided | "Draw the route as a line on a map." |
| `get_timeline` | `tripId`, `types?` (e.g. `["photo","note"]`), `cursor?`, `limit` (1–200, default 50) | The trip's events in capture order, paginated with an opaque cursor | "What did Mike capture on the morning of the 4th?" |
| `get_stays` | `tripId` | Detected dwells, longest first, with the count of events captured during each | "Where did he stop the longest?" |
| `get_event` | `eventId` | One event's full properties, labels, coordinates, and a 15-minute attachment link when it has a file | "Show me that photo full-size." |
| `where_at` | `iso_time` (ISO 8601 instant) | The nearest visible GPS fix to that moment, plus the five nearest-in-time events across all trips | "Where was Mike at 6 pm on Friday?" |
| `query_graph` | `cypher`, `params?` | Anything the fixed tools don't cover, via read-only Cypher (the query language of the Neo4j graph database) | "Which day of the trip had the most photos?" |

Two MCP resources round out the surface:

- `graph://schema` — a markdown page with the node labels, the edge table
  with directions, the event-ordering idiom, and worked Cypher examples. The
  server's instructions tell clients to read it before using `query_graph`.
- `graph://stats` — live node and edge counts by label and type.

### The prompt book

The eight slash-command prompts in the table above are the top of the friend
prompt book (PRD §12), shipped as MCP prompt templates in
[services/mcp/src/prompts.ts](src/prompts.ts). Each one renders to a single
user message that tells the AI which tools to call and what voice to adopt —
the client's model does the rest. All arguments (`day`, `rounds`) are
optional free-text strings.

### Transport

The server speaks MCP's streamable-HTTP transport in its fully stateless
form:

- **POST only.** GET and DELETE return 405. There is no SSE (server-sent
  events) push stream and there are no sessions: each request gets a fresh
  MCP server and transport, and the whole exchange is buffered into one JSON
  response ([src/handler.ts](src/handler.ts)). This fits Lambda, where no
  state survives between requests.
- **Path-agnostic.** CloudFront forwards `/mcp` verbatim while direct calls
  to the Lambda's own URL arrive at `/`; the handler accepts a POST on any
  path.
- **Credentials** ride in the `Authorization: Bearer <token>` header, or in
  a `?token=` query parameter for clients that cannot set headers
  ([services/shared/src/tokens.ts](../shared/src/tokens.ts)).
- **Origin lock.** The Lambda's public Function URL is unauthenticated
  (friends' MCP clients cannot AWS-sign requests), but it serves only
  requests carrying the secret `x-origin-verify` header that CloudFront
  injects — everything else gets 403. So all real traffic passes through
  CloudFront and its firewall ([infra/lib/mcp-stack.ts](../../infra/lib/mcp-stack.ts)).

### Access tiers

Three roles, defined in [services/mcp/src/server.ts](src/server.ts):

| Tier | How you get it | What it unlocks |
|---|---|---|
| `public` | Nothing — connect anonymously | The full read toolset, scrubbed the same as everyone |
| `friend` | Bearer token with role `friend` | Same data as `public` today; marks the trusted tier future features will hang off, and keys the reserve in-Lambda rate limiter (off today — see [Rate limiting](#rate-limiting)) by token instead of IP |
| `owner` | Bearer token with role `owner` | Everything above, plus time-limited download links for non-image attachments (video/audio) in `get_event` — the only role-gated behavior in the server |

Anonymous access is an explicit owner decision, not an accident: the
`WOS_MCP_PUBLIC` environment variable (CDK context `mcpPublic`, default true)
opens the `public` tier, and the privacy scrub is identical for it. One
sharp edge: a presented token that fails verification is always rejected
with 401, even while the anonymous tier is open — explicit credentials are
explicit intent.

Tokens are 32 random bytes, base64url-encoded. The server never stores raw
tokens: only SHA-256 hashes live in the SSM parameter `/wos/tokens` (a plain
String parameter — hashes are not secrets, and Parameter Store is free where
Secrets Manager bills per secret). Verification is constant-time and honors
per-token expiry ([services/shared/src/tokens.ts](../shared/src/tokens.ts)).
Mint, list, and revoke with `just mint-token --role friend --label alice
--ttl 30d`, `just list-tokens`, `just revoke-token --label alice`.

### The privacy scrub

Every tool result passes through the scrub in
[services/mcp/src/scrub.ts](src/scrub.ts) before it leaves the server. No
tier is exempt — the owner included. Privacy zones (circles or polygons
around places like home) are loaded from DynamoDB with a 60-second cache, so
a zone edit takes effect across all tools within about a minute.

- **Drop zones** null the coordinates but keep the row: a note captured
  inside one comes back with its text intact and `coords: null` — the same
  view the public blog shows, so the MCP surface never reveals less than the
  blog does.
- **Mask zones** relocate in-zone coordinates to the zone's public decoy
  point (for example, a whole neighborhood can present as one transit
  station).
- **Routes** get drop-zone positions removed — the gap in the line is
  deliberate — and masked runs collapsed to a single decoy point.
- **Device metadata** keys (`idfv`, `battery*`, `thermal*`, `lowPowerMode`,
  `systemVersion`, `model`) are stripped recursively — belt and suspenders,
  since the graph-writer never stores them in the first place.
- **A final gate** drops any row that still carries a zone-interior
  coordinate after rewriting — including renamed or anonymous numeric pairs
  that a crafted `query_graph` projection might smuggle through.
- **`where_at`** cooperates with the scrub: since in-zone fixes come back
  without coordinates, it over-fetches candidate fixes and answers with the
  nearest one that still has coordinates.

The scrub errs private by design: boundary points count as inside,
false-positive drops are acceptable, and malformed zone data makes the
loader throw rather than serve unscrubbed rows. CI enforces 100% branch
coverage on `scrub.ts`.

### Rate limiting

Two layers, outermost first:

1. **AWS WAF** (Amazon's web application firewall) on the CloudFront
   distribution: rule `mcp-rate-per-ip` caps traffic at 300 requests per 5
   minutes per IP on paths starting with `/mcp`
   ([infra/lib/web-stack.ts](../../infra/lib/web-stack.ts)). This layer is
   always on.
2. **An in-Lambda limiter**, active only when the `WOS_RATE_LIMIT_PER_HOUR`
   environment variable is set — a cost kill switch held in reserve (PRD
   §16.7), not billing-grade metering. The deploy does not set it today, so
   this layer is off. When on, it counts per hour per caller — token hash
   for tokened callers, `ip:<first x-forwarded-for entry>` for anonymous
   ones — and answers 429 over the limit
   ([src/rate-limit.ts](src/rate-limit.ts)). It is per Lambda container and
   approximate by design.

### How it reaches the graph — read-only, twice over

All graph access goes through the shared client in
[services/shared/src/graph.ts](../shared/src/graph.ts). The server is
constructed with only the client's read method — the write API is not even
visible to its code. Enforcement is layered:

1. **App layer:** `query_graph` runs a deny-list over write verbs
   ([src/cypher-guard.ts](src/cypher-guard.ts)). This exists mostly to give
   friendly error messages; it also injects `LIMIT 200` when a query has
   none, and every query runs under a 10-second timeout.
2. **Database layer (the real one):** on AuraDB (the default, Neo4j's
   managed cloud service) every statement runs inside the driver's
   `executeRead`, so a write clause that slips past the regex dies in the
   database's read transaction. In the alternative Neptune mode (AWS's graph
   database), the Lambda's IAM role carries only `neptune-db:connect` and
   `neptune-db:ReadDataViaQuery`
   ([infra/lib/mcp-stack.ts](../../infra/lib/mcp-stack.ts)).

The fixed tools use parameterized Cypher throughout and order events by
capture time with a receipt-ULID tie-break — the idiom `graph://schema`
documents for `query_graph` users.

### Configuration

Environment variables on the Lambda, set by
[infra/lib/mcp-stack.ts](../../infra/lib/mcp-stack.ts):

| Variable | What it is |
|---|---|
| `WOS_GRAPH_MODE` | `aura` (default) or `neptune` |
| `WOS_GRAPH_SECRET_ARN` | Secrets Manager secret with the graph credentials; resolved into `WOS_GRAPH_URI/USER/PASSWORD` at cold start, not deploy time |
| `WOS_NEPTUNE_ENDPOINT` | `https://<cluster>:8182` (neptune mode only) |
| `WOS_ZONES_TABLE` | DynamoDB table holding the privacy zones |
| `WOS_ASSETS_BUCKET` | S3 bucket the presigned attachment links point into |
| `WOS_TOKENS_PARAM` | SSM parameter name for the token allowlist (`/wos/tokens`) |
| `WOS_MCP_PUBLIC` | `'true'` serves anonymous callers as role `public` (default true) |
| `WOS_ORIGIN_VERIFY_SECRET_ARN` | The shared secret CloudFront injects and the Lambda checks; resolved at cold start |
| `WOS_RATE_LIMIT_PER_HOUR` | Per-caller hourly cap; unset today, so the in-Lambda limiter is off |
| `WOS_TOKENS` | Inline JSON token list — local-development override that skips SSM |

Secrets resolve at Lambda cold start rather than being baked in at deploy
time, so rotating a secret needs no redeploy.

### Running and testing

- Unit tests (no AWS, no Docker): `cd services/mcp && npm test` — vitest,
  with coverage gates (80% lines overall, 100% branches on `src/scrub.ts`).
- Integration tests ([test/tools.int.test.ts](test/tools.int.test.ts),
  [test/journey-july4.int.test.ts](test/journey-july4.int.test.ts)) need
  Docker for a `neo4j:5` testcontainer and auto-skip without it. The journey
  test runs the whole story: events go through the real capture API and
  graph-writer into a real Neo4j, then every tool is exercised through a
  real MCP client, with drop and mask zones in place. This is how the server
  is verified — integration-tested end to end; a full public trip has not
  yet been served in production.
- To test against an external Neo4j instead of a container, set
  `WOS_GRAPH_URI` / `WOS_GRAPH_USER` / `WOS_GRAPH_PASSWORD`; test trips are
  prefixed `test-` and torn down.
- Typecheck: `npm run typecheck`.
- Deploy: never by hand. CI deploys on merge to main; the first deploy and
  break-glass path is `just bootstrap-*` (see
  [docs/GETTING_STARTED.md](../../docs/GETTING_STARTED.md)). The stack is
  `WosMcpStack`.

### Where to look next

- [src/server.ts](src/server.ts) — the tools, resources, and prompts;
  transport-agnostic factory.
- [src/handler.ts](src/handler.ts) — the Lambda adapter: origin check, token
  auth, rate limit, one server per request.
- [src/scrub.ts](src/scrub.ts) — the privacy scrub.
- [src/auth.ts](src/auth.ts) / [src/zones.ts](src/zones.ts) — cached loaders
  for the token allowlist (5 minutes) and privacy zones (60 seconds).
- [infra/lib/mcp-stack.ts](../../infra/lib/mcp-stack.ts) and
  [infra/lib/web-stack.ts](../../infra/lib/web-stack.ts) — the Lambda stack
  and the CloudFront behavior plus WAF rule in front of it.
- [services/shared](../shared) — the event contract, graph client, and token
  helpers this server imports rather than redefines.
