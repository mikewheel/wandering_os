# WosApiStack — the public HTTP front door

WosApiStack is the CloudFormation stack (a bundle of AWS resources deployed as one unit by the AWS CDK) that holds the HTTP API the iOS capture app talks to: an API Gateway HTTP API named `wos-api` with six Lambda-backed handlers — produce (ingest an event), consume (poll for bot replies), privacy-zones (manage areas whose coordinates must never be published), live (start and stop the paid Flink stream job from the phone), trips (publish or take down a trip's public page), and health. It is the platform's only public write path: everything an event later becomes — an archive object, a graph node, a line on a published trip page — starts as a `POST /v1/produce` here. The stack is defined in [infra/lib/api-stack.ts](../lib/api-stack.ts).

## How it fits

![WosApiStack routes and downstream writes](../../docs/diagrams/stack-api.svg)

Diagram index, sources, and editable Lucid versions: [docs/diagrams](../../docs/diagrams/README.md)

The stack consumes HTTPS requests (in production at `https://api.travel.michaelwheeler.ai`) and produces three things per accepted event: the canonical event envelope on the Kafka topic `wos.events.v1` (Kafka is the event bus — a durable message log every downstream consumer reads from), any binary attachment as an object in the assets bucket, and a receipt row in the ledger table. The consume route reads the inbox table; the zones routes read and write the zones table; the trips routes read and write the ledger and reach into [WosWebStack](wos-web-stack.md) — emptying the blog bucket and invalidating CloudFront on takedown, async-invoking its publisher on publish; the live route is control plane only, starting and stopping the Flink job without touching any data store. Buckets and tables belong to [WosCoreStack](wos-core-stack.md); the Kafka credentials and broker address come from [WosBusStack](wos-bus-stack.md); the blog bucket, CloudFront distribution, and publisher function the trips route drives come from [WosWebStack](wos-web-stack.md); the custom domain's hosted zone and TLS certificate come from WosDnsStack.

| Route | Lambda | Timeout / memory | What it does |
| --- | --- | --- | --- |
| `POST /v1/produce` | `ProduceFn` | 29 s / 1024 MB | Validate and accept an event or batch (multipart/form-data with a JSON `event` or `events` part, plus at most one binary part — named `blob` by the shipped v0.1.0 app), store the blob in the assets bucket, record a ledger receipt, publish the envelope to `wos.events.v1`. |
| `GET /v1/consume` | `ConsumeFn` | 10 s / 128 MB | Return pending bot replies from the inbox table. |
| `PUT` + `GET /v1/privacy-zones` | `ZonesFn` | 10 s / 128 MB | Read and write privacy zones in the zones table. |
| `GET` + `POST /v1/live` | `LiveFn` | 10 s / 128 MB | Report the MSF Flink stream job's status, or start/stop it (`{desired:"on"｜"off"}`). Async — a toggle returns the transitional status; poll `GET` until it settles. Control plane only: never touches Kafka, S3, or the graph. |
| `POST /v1/trips/{tripId}/publish` + `DELETE /v1/trips/{tripId}` | `TripsFn` | 29 s / 128 MB | Publish async-invokes the final-pass publisher (and un-hides the trip); delete takes the page down — marks it hidden in the ledger, sweeps `trips/<id>/*` from the blog bucket, and invalidates CloudFront. Hide-not-delete: nothing leaves the archive. |
| `GET /v1/health` | `HealthFn` | 5 s / 128 MB | Liveness check; reports the git commit it was built from. |

**Authentication** happens inside the functions, not at the gateway: produce, consume, zones, live, and trips all require a bearer token with the `owner` role, checked against SHA-256 hashes stored in the SSM parameter `/wos/tokens` (owned by [WosCoreStack](wos-core-stack.md); entries are minted with `just mint-token`). Health is unauthenticated.

**Compatibility promise**: `/v1/produce` accepts the v0.1.0 app payload forever — the shape the first shipped iOS build sends (`{id, type, createdAt, text?, metadata?, blob?}` with legacy type names). Golden fixtures in [services/shared/fixtures/](../../services/shared/fixtures/) pin that wire shape in tests, so an old phone in the field never breaks.

## Resources

| Logical name | AWS service | What it is for |
| --- | --- | --- |
| `ProduceFn`, `ConsumeFn`, `ZonesFn`, `LiveFn`, `TripsFn`, `HealthFn` | Lambda (Node.js 22) | The six route handlers, entries under [services/api/src/](../../services/api/src/). |
| `HttpApi` | API Gateway v2 (HTTP API) | `wos-api`, the public endpoint with the routes above. |
| `Api5xxAlarm` | CloudWatch | Fires when the API returns more than 5 server errors in each of three consecutive 5-minute periods. No notification action — a state to check, not a page. |
| `ApiDomain`, `ApiMapping`, `ApiAlias` | API Gateway v2 custom domain + Route 53 A-record | `api.<domainName>` — only created when `domainReady=true` and WosDnsStack has issued the certificate. |

## IAM in plain English

Each function gets only what its route needs:

- **ProduceFn** may read the Confluent secret (to publish to Kafka), write objects to the assets bucket, read and write the ledger table, and read `/wos/tokens`.
- **ConsumeFn** may read the inbox table and read `/wos/tokens`.
- **ZonesFn** may read and write the zones table and read `/wos/tokens`.
- **LiveFn** may read `/wos/tokens` and — scoped to exactly the one MSF Flink application, no wildcard — describe it, start it, stop it, and list its snapshots; it cannot create, delete, or reconfigure the app, or reach any other resource.
- **TripsFn** may read and write the ledger table (trip visibility and the publish cooldown), read `/wos/tokens`, invoke exactly the WosWebStack publisher function (no wildcard), delete and list the blog bucket's `trips/*` objects, read and write the friend-facing `trips/index.json` listing, and create CloudFront invalidations.
- **HealthFn** has no grants beyond the Lambda basics.

## Inputs and outputs

**Props** ([`ApiStackProps`](../lib/api-stack.ts)): the shared `WosConfig`, plus the `core`, `bus`, `dns`, and `web` stacks (TripsFn reaches into [WosWebStack](wos-web-stack.md) for the blog bucket, the CloudFront distribution, and the publisher function; the dependency is acyclic because Web is constructed before Api). Config fields read, from [infra/lib/config.ts](../lib/config.ts):

| Context key | Default | Used for |
| --- | --- | --- |
| `confluentBootstrap` | placeholder until seeded (see [WosBusStack](wos-bus-stack.md)) | Passed to ProduceFn as `WOS_KAFKA_BROKERS`. |
| `domainName` | `travel.michaelwheeler.ai` | The custom domain is `api.<domainName>`. |
| `domainReady` | `false` (`true` in the checked-in [infra/cdk.json](../cdk.json)) | Gates the custom domain, mapping, and alias record. |

**Environment variables**:

| Function | Variables |
| --- | --- |
| `ProduceFn` | `WOS_ASSETS_BUCKET`, `WOS_LEDGER_TABLE`, `WOS_TOKENS_PARAM`, `WOS_KAFKA_BROKERS`, `WOS_KAFKA_SECRET_ARN` |
| `ConsumeFn` | `WOS_INBOX_TABLE`, `WOS_TOKENS_PARAM` |
| `ZonesFn` | `WOS_ZONES_TABLE`, `WOS_TOKENS_PARAM` |
| `LiveFn` | `WOS_TOKENS_PARAM`, `WOS_MSF_APP` |
| `TripsFn` | `WOS_LEDGER_TABLE`, `WOS_TOKENS_PARAM`, `WOS_WEB_BUCKET`, `WOS_DISTRIBUTION_ID`, `WOS_PUBLISHER_FN` |
| `HealthFn` | `WOS_BUILD_SHA` (baked at synth from `GITHUB_SHA`; `dev` locally) |

Note that `WOS_KAFKA_SECRET_ARN` is the secret's ARN, never its value — see decisions below.

**Outputs**: `ApiUrl` (the raw API Gateway endpoint, always) and `ApiCustomDomain` (`https://api.<domainName>`, when the domain is wired).

## Why it is built this way

- **Why 29 seconds and 1 GB on the produce function?** API Gateway cuts off synchronous integrations at roughly 30 seconds, so 29 s is the highest useful function timeout. 1 GB covers multipart parsing plus the S3 put with headroom; the latency target is a p50 under 400 ms.
- **Why do environment variables carry a secret ARN instead of the secret value?** CloudFormation's dynamic references (`{{resolve:secretsmanager:…}}`) only re-resolve when the environment property itself changes, which stranded services on placeholder credentials across several deploys. Since PR #37 (July 2026), functions receive the ARN and resolve the value at cold start via [services/shared/src/secrets.ts](../../services/shared/src/secrets.ts), cached for five minutes per container. Rotating the Confluent key is now a secret write, with no redeploy.
- **Why is the token store an SSM parameter instead of Secrets Manager?** `/wos/tokens` holds only SHA-256 hashes of the bearer tokens, never the tokens themselves (the hashes-in-SSM design is PRD §16.8), so there is nothing secret in it — and a standard parameter is free where each Secrets Manager secret costs $0.40/month. The handlers load and cache the hash list for five minutes per container ([services/api/src/auth.ts](../../services/api/src/auth.ts)).
- **Why does the custom domain terminate at API Gateway rather than CloudFront?** Only the friend-facing website and the MCP endpoint sit behind CloudFront (in WosWebStack). The device API has one client — the phone — so `api.travel.michaelwheeler.ai` is a plain API Gateway custom domain with its own Route 53 alias and a certificate from WosDnsStack.
- **Why does health report a build SHA?** `GET /v1/health` returning the deployed commit makes "which build is serving right now" a one-`curl` question after any deploy.

## As deployed (July 2026)

Live in AWS account 458443189947, us-east-1: HTTP API id `0gvffzr8i6`, custom domain `https://api.travel.michaelwheeler.ai`. Try it:

```
curl https://api.travel.michaelwheeler.ai/v1/health
```

The produce path is exercised in production — the July 2026 smoke tests pushed real events through produce, Kafka, the archiver, and the graph-writer. The consume path is deployed and integration-tested, but the bot that fills the inbox has not yet run in production, so no real replies have flowed through it.

## Build, test, deploy

- Tests (in-memory synthesis, no AWS credentials or Docker): `cd infra && npm test`. Handler behavior is tested in the [services/api](../../services/api/) workspace (`npm test --workspaces`), including the v0.1.0 golden-fixture tests.
- Synthesize templates: `cd infra && npm run synth`.
- Deploy: never hand-run `cdk deploy`. First deploy and break-glass use `just bootstrap-*` (see [docs/GETTING_STARTED.md](../../docs/GETTING_STARTED.md)); after go-live, every change ships via CI on merge to `main`.

## Where to look next

- [infra/lib/api-stack.ts](../lib/api-stack.ts) — the stack definition.
- [services/api](../../services/api/) — the six handlers and their tests.
- [services/shared/fixtures/](../../services/shared/fixtures/) — the normative v0.1.0 wire shape.
- [wos-bus-stack.md](wos-bus-stack.md) — where the published events go next.
- [docs/PRD.md](../../docs/PRD.md) §3 (event contract) and §5.4 (API design).
