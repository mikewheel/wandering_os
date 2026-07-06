# WosWebStack — CloudFront, the blog bucket, and the publishers

WosWebStack serves everything a visitor sees at
`https://travel.michaelwheeler.ai`: the trip website, its JSON data files, and
the `/mcp` endpoint — all through one CloudFront distribution (AWS's CDN) in
front of a private S3 bucket, with an AWS WAF (web application firewall) rate
rule guarding `/mcp`. The same stack runs the two Lambdas that write the
site's content: the live-publisher (Kafka-triggered, keeps the live page fresh
during a trip) and the full-trip publisher (manual final pass). It is one CDK
stack (a TypeScript program that compiles to one AWS CloudFormation stack — a
group of cloud resources deployed as a unit), defined in
[infra/lib/web-stack.ts](../lib/web-stack.ts).

![WosWebStack diagram](../../docs/diagrams/stack-web.svg)

Diagram index, sources, and editable Lucid versions: [docs/diagrams](../../docs/diagrams/README.md)

## How it fits

This is the delivery end of the pipeline. Events produced by the iOS app land
on the Kafka topic `wos.events.v1` (Kafka is the platform's event bus; a topic
is a named stream); the live-publisher consumes them and writes JSON and image
files into the blog bucket, which CloudFront serves to browsers. The
distribution also fronts the MCP server Lambda from
[WosMcpStack](wos-mcp-stack.md) under the `/mcp` path, so the website and the
MCP endpoint share one domain, one certificate, and one WAF.

| Direction | Resource | Purpose |
| --- | --- | --- |
| In (HTTP) | `https://travel.michaelwheeler.ai` | website, `data.json`, `live.json` for browsers |
| In (HTTP) | `https://travel.michaelwheeler.ai/mcp` | MCP requests, proxied to the WosMcpStack Lambda |
| In (Kafka) | topics `wos.events.v1` and `wos.derived.v1` | live-publisher input |
| Reads | Archive + assets buckets (S3, WosCoreStack), zones table (DynamoDB), AuraDB graph | publisher source data |
| Writes | Blog bucket (S3, this stack) | the published site |
| Writes | Ledger table (DynamoDB, WosCoreStack) | live-publisher debounce marker |
| Out (SQS) | `wos-events-dlt` queue (WosBusStack) | failed live-publisher batches |

Build and test: `cd infra && npm install && npm test` plus `npm run synth`
(no AWS credentials needed); the publisher services' unit tests run with
`npm test --workspaces` from the repo root. Deploys ship via CI on merge to
`main` (CI also syncs the web viewer build into the bucket and invalidates the
distribution); first-time and break-glass deploys use `just bootstrap-*` (see
[docs/GETTING_STARTED.md](../../docs/GETTING_STARTED.md)).

## What the stack creates

- **`BlogBucket`** (S3): private — all public access blocked, SSE-S3
  encryption, SSL enforced, retained on stack deletion. The web viewer build
  lives at the bucket root; published trips under `trips/<tripId>/`.
  CloudFront reads it through Origin Access Control (OAC), the mechanism that
  lets the CDN fetch from a bucket no one else can reach.
- **CloudFront distribution** with per-path cache behaviors (next section),
  price class 100 (the cheapest edge-location set, free-tier friendly), and
  default root object `index.html`.
- **CloudFront function `TripDeepLinkFn`** — a few lines of JavaScript that
  run at the edge on every request matching the two `trips/*` behaviors,
  making path-style trip links like `/trips/<tripId>/` serve the viewer
  (details below). Billed per request with a 2-million-per-month free tier
  and no idle cost, so it needs no PRD §16.1 cost-table entry.
- **WAF web ACL** with one rate rule (below), attached to the distribution.
- **Route 53 alias record** pointing `travel.michaelwheeler.ai` at the
  distribution — created only when `domainReady=true` and the
  [WosDnsStack](wos-dns-stack.md) certificate exists.
- **`PublisherFn`** (Lambda, 1536 MB, 5-minute timeout): the full-trip
  publisher. Manual invoke only; `just publish --trip <id>` runs the same core
  from the CLI. Integration-tested; not yet exercised in production — no real
  trip has been published as of July 2026.
- **`LivePublisherFn`** (Lambda, 1536 MB, 2-minute timeout) plus two Kafka
  event source mappings (the AWS-managed pollers that read a topic and invoke
  the Lambda): topic `wos.events.v1` under consumer group `wos-live-publisher`
  and topic `wos.derived.v1` under `wos-live-publisher-derived`. Both: batch
  100, start from the earliest retained record (`TRIM_HORIZON`), `BASIC_AUTH`
  against the Confluent Cloud secret, failures to the `wos-events-dlt` SQS
  queue. An `OffsetLag` CloudWatch alarm fires on sustained consumer lag
  above 1000.
- **Outputs**: `BlogBucketName`, `DistributionId`, `DistributionDomainName`
  (used by CI), and `McpPublicUrl` — the MCP URL clients should actually use
  (`https://travel.michaelwheeler.ai/mcp`). The raw Function URL output by
  WosMcpStack rejects direct callers by design.

Both publisher Lambdas bundle the image library `sharp` for the Lambda's
linux-x64 target via [infra/lib/bundling.ts](../lib/bundling.ts), so deploys
from a Mac need no Docker.

## Per-path cache behaviors

CloudFront picks the first behavior whose path pattern matches, in the order
listed here. The split exists because the site mixes three very different
kinds of content: an API, JSON files that must stay fresh, and assets that
never change.

| Path pattern | Origin | Caching | Why |
| --- | --- | --- | --- |
| `mcp*` | MCP Lambda Function URL | disabled; all HTTP methods; HTTPS only | API traffic. CloudFront injects the `x-origin-verify` header and forwards everything from the viewer except the `Host` header |
| `*/live.json` | blog bucket | disabled | the live-trip heartbeat; every poll must see the newest write |
| `*/data.json` | blog bucket | 30-second TTL | near-live map data without an origin hit per poll |
| `trips/index.json` | blog bucket | 30-second TTL | the publisher-maintained trip listing the viewer's footer switcher reads — mutable, so it needs its own carve-out |
| `trips/*/` | blog bucket | `CACHING_OPTIMIZED` managed policy | trip *pages*: the deep-link function rewrites these to the viewer's `index.html`, which changes on every viewer deploy — so shell caching, never immutable |
| `trips/*` | blog bucket | up to 365 days | published assets are addressed by event id and never rewritten, so they cache forever |
| default | blog bucket | `CACHING_OPTIMIZED` managed policy | the web viewer build (HTML, JS, CSS) |

The order is load-bearing: everything mutable under the `trips/` prefix —
the per-trip JSON files, the bucket-wide `trips/index.json`, and the
`trips/*/` page URLs — is listed before the immutable `trips/*` catch-all,
or it would cache for up to a year. The synth test asserts the ordering and
the policy split ([infra/test/synth.test.ts](../test/synth.test.ts)).

### Path-style trip links

`https://travel.michaelwheeler.ai/trips/<tripId>/` is a viewer *page*, not
an S3 key — the publishers write no per-trip `index.html`. The
`TripDeepLinkFn` CloudFront function (added July 2026; the live distribution
serves it once the next backend deploy is dispatched) is attached as a
viewer-request function to the `trips/*/` and `trips/*` behaviors: a
single-segment `/trips/<tripId>/` request is rewritten at the edge to
`/index.html`, and the viewer reads the trip id back out of the path
([web/src/config.ts](../../web/src/config.ts)); the slashless
`/trips/<tripId>` variant gets a 301 redirect to the trailing-slash form,
query string intact. Real trip files pass through untouched.

This is deliberately not the usual single-page-app fallback that maps
CloudFront 403/404 errors to `/index.html`: custom error responses are
distribution-wide, so they would also rewrite `/mcp` errors — WAF rate-limit
blocks included — into HTML, and turn a missing trip `data.json` into a
`200` HTML response for the viewer's poller. The synth test pins the
decision: no custom error responses, no function association on `mcp*`, and
`trips/*/` listed before `trips/*`
([infra/test/synth.test.ts](../test/synth.test.ts)).

One deploy-time detail is intentional: the `x-origin-verify` header value is
baked into the distribution's origin config, because CloudFront cannot read a
Secrets Manager secret at request time. That secret is generated once with its
final value and never refilled, so it is immune to the stale-reference problem
that moved every other secret to cold-start resolution (July 2026, PR #37).

## The WAF rate rule

The web ACL ([infra/lib/web-stack.ts](../lib/web-stack.ts)) has a default
allow action and exactly one rule, `mcp-rate-per-ip`: block any IP that sends
more than 300 requests per 5 minutes to paths starting with `/mcp`
(case-insensitive). Website traffic is not rate-limited — cached GETs are
cheap — but every `/mcp` request invokes a Lambda and can query the graph, so
the public MCP endpoint is where a flood would cost money. This rule is the
front-line flood control; the MCP Lambda's reserved-concurrency backstop is
deliberately off by default (see [wos-mcp-stack.md](wos-mcp-stack.md)).
Metrics land in CloudWatch under `wos-web` (the ACL) and `wos-mcp-rate` (the
rule). Cost, recorded per the project's FinOps invariant: about $6/month plus
$0.60 per million requests.

## The publishers

Both publishers build the same JSON contract
([services/publisher/src/schema.ts](../../services/publisher/src/schema.ts)):
`data.json` (trip, route, stays, events) and `live.json` (status heartbeat and
stats). The schema rejects unknown keys so device metadata cannot leak into
the published files.

- The **live-publisher** reacts to events during a trip. It debounces writes
  with a marker in the ledger table — `WOS_DEBOUNCE_SEC=45` by default; raise
  it to 300 under load as a kill-switch lever.
- The **full-trip publisher** runs once at trip end and re-encodes everything,
  including images (hence 1536 MB — `sharp` is CPU-bound and Lambda memory
  buys CPU).
- Both read the S3 event archive as well as the graph, so publishing still
  works with the graph paused or absent — an explicit kill-switch design.

Two event source mappings, two consumer groups: Lambda identifies a
self-managed-Kafka mapping by its endpoints and consumer group — the topic is
not part of the identity — so a second mapping reusing `wos-live-publisher`
would fail as a duplicate. Offsets are tracked per group and topic anyway, so
the suffixed second group changes nothing semantically.

## Configuration

Context flags (from [infra/cdk.json](../cdk.json), parsed in
[infra/lib/config.ts](../lib/config.ts)): `graphMode` (`aura` live),
`domainName` (`travel.michaelwheeler.ai`), `domainReady` (`true` live — gates
the alias and certificate), `confluentBootstrap` (Kafka bootstrap servers,
re-passed from SSM `/wos/kafka/bootstrap` on every deploy).

Environment variables on both publishers: `WOS_WEB_BUCKET`,
`WOS_ASSETS_BUCKET`, `WOS_ARCHIVE_BUCKET`, `WOS_ZONES_TABLE`,
`WOS_GRAPH_MODE`, `WOS_GRAPH_SECRET_ARN`. The live-publisher adds
`WOS_LEDGER_TABLE` and `WOS_DEBOUNCE_SEC`. Env vars carry secret **ARNs**,
never values; [services/shared/src/secrets.ts](../../services/shared/src/secrets.ts)
resolves them at Lambda cold start.

## Where to look next

- [wos-mcp-stack.md](wos-mcp-stack.md) — the Lambda behind the `mcp*`
  behavior and the full origin-lock story.
- [wos-dns-stack.md](wos-dns-stack.md) — where the domain and certificate come
  from, and what `domainReady` gates.
- [services/publisher/src/schema.ts](../../services/publisher/src/schema.ts)
  — the strict contract for `data.json` and `live.json`.
