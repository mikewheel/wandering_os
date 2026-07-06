# WosMcpStack — the public MCP endpoint

WosMcpStack runs the Wandering OS MCP server. MCP (Model Context Protocol) is an
open standard that lets AI assistants call tools over HTTP; this stack's single
Lambda function answers read-only questions about trips — routes, photos,
current status — for friends' AI clients and, by explicit owner decision, for
anonymous visitors. It is one CDK stack, meaning a TypeScript program that
compiles to one AWS CloudFormation stack: a group of cloud resources deployed
and updated as a unit. The source is
[infra/lib/mcp-stack.ts](../lib/mcp-stack.ts).

![WosMcpStack diagram](../../docs/diagrams/stack-mcp.svg)

Diagram index, sources, and editable Lucid versions: [docs/diagrams](../../docs/diagrams/README.md)

## How it fits

The MCP server sits at the read-only end of the pipeline. Events flow from the
iOS app through Kafka into the graph database and the S3 archive; this stack
reads what earlier stages wrote and never writes anything back. Requests reach
it only through the CloudFront distribution owned by
[WosWebStack](wos-web-stack.md), which serves it at
`https://travel.michaelwheeler.ai/mcp`.

| Direction | Resource | Purpose |
| --- | --- | --- |
| In (HTTP) | `POST https://travel.michaelwheeler.ai/mcp` | MCP requests, fronted by CloudFront and AWS WAF |
| Reads | AuraDB graph (credentials in the WosGraphStack secret) | trip and event queries, read-only |
| Reads | Zones table (DynamoDB, WosCoreStack) | privacy zones, so scrubbed coordinates never leave |
| Reads | Assets bucket (S3, WosCoreStack) | presigned download URLs for photos and videos |
| Reads | SSM parameter `/wos/tokens` | SHA-256 hashes of bearer tokens, for auth |
| Reads | `OriginVerify` secret (this stack) | the shared secret behind the origin lock |

Build and test: `cd infra && npm install && npm test` (synth-time assertions in
[infra/test/synth.test.ts](../test/synth.test.ts); no AWS credentials needed)
and `npm run synth`. Deploys ship via CI on merge to `main`; first-time and
break-glass deploys use `just bootstrap-*` (see
[docs/GETTING_STARTED.md](../../docs/GETTING_STARTED.md)).

## What the stack creates

- **`OriginVerify` secret** (Secrets Manager): a generated 48-character shared
  secret. CloudFront sends it to the Lambda on every request as the
  `x-origin-verify` header; the Lambda knows it via its ARN and reads it at
  cold start.
- **`McpFn` Lambda**: Node.js 22, 512 MB, 29-second timeout, bundled from
  [services/mcp/src/handler.ts](../../services/mcp/src/handler.ts). In the
  default `graphMode=aura` it needs no VPC; in `neptune` mode it joins the
  graph VPC.
- **Lambda Function URL** — a public HTTPS endpoint attached directly to the
  Lambda, no API Gateway in front — with `authType: NONE` (see below).
- **IAM grants**, all read-only: the zones table, the assets bucket,
  `/wos/tokens`, the `OriginVerify` secret, and the Aura graph secret. In
  `neptune` mode the role gets only `neptune-db:connect` and
  `neptune-db:ReadDataViaQuery`, so the graph is read-only at the IAM layer as
  well as in code (the graph client uses read transactions only).
- **Output `McpUrl`**: the raw Function URL. Do not point clients at it — see
  the trap below.

## A public URL that is not actually open

The Function URL uses `authType: NONE` on purpose. AWS's own auth option
(`AWS_IAM`) requires callers to cryptographically sign each request with AWS
credentials, which friends' MCP clients cannot do. Instead, three layers sit in
front of the handler logic:

1. **WAF rate rule** (in [WosWebStack](wos-web-stack.md)): an IP sending more
   than 300 requests per 5 minutes to `/mcp` paths is blocked at the edge.
2. **Origin lock**: CloudFront injects the `x-origin-verify` header on every
   request it forwards. The handler checks it before anything else and returns
   403 on a missing or wrong value, using a constant-time comparison
   ([services/mcp/src/handler.ts](../../services/mcp/src/handler.ts)). Anyone
   who discovers the raw Function URL and calls it directly gets 403 — there is
   no way around the WAF.
3. **Bearer tokens in the handler**: clients send `Authorization: Bearer
   <token>` (or `?token=` for clients that cannot set headers). The handler
   hashes the token and looks it up in `/wos/tokens`, which stores only SHA-256
   hashes with a role (`owner` or `friend`). Because `mcpPublic=true` in the
   live config, tokenless requests are also served, under an anonymous `public`
   role with the same privacy scrubbing as `friend` — but a presented token
   that fails verification is still rejected with 401.

The server is stateless and accepts `POST` only; other methods get 405.

### The two-URLs trap

Two stack outputs contain an MCP URL, and only one works from outside.
`WosMcpStack.McpUrl` is the raw Function URL, which the origin lock 403s.
`WosWebStack.McpPublicUrl` (`https://travel.michaelwheeler.ai/mcp`) is the
CloudFront path clients must use. A CI smoke test once pointed at the raw URL
and read the lock as an outage (fixed in PR #36) — always use `McpPublicUrl`.

### Why reserved concurrency is opt-in

Reserved concurrency caps how many copies of one Lambda may run at once — a
backstop so a flood of public MCP traffic cannot soak the account's shared
concurrency pool or the fixed-capacity graph database. It was originally
hardcoded to 10, and the deploy failed: AWS requires 10 units of an account's
pool to stay unreserved, and a brand-new account's ceiling is so low that
reserving anything would dip below that floor (PR #22, July 2026). The cap is
now gated
behind the `mcpReservedConcurrency` context value, unset by default; the WAF
rate rule is the front-line flood control. After a Service Quotas increase,
re-enable the backstop with the one documented hand-run deploy:

```sh
npx cdk deploy WosMcpStack -c mcpReservedConcurrency=25
```

(Runbook: [docs/GETTING_STARTED.md](../../docs/GETTING_STARTED.md).)

## Configuration

Context flags (from [infra/cdk.json](../cdk.json) or `-c`, parsed in
[infra/lib/config.ts](../lib/config.ts)):

| Flag | Live value | Effect here |
| --- | --- | --- |
| `graphMode` | `aura` | Aura secret and no VPC; `neptune` swaps in a VPC and read-only `neptune-db` IAM |
| `mcpPublic` | `true` | serve tokenless requests under the anonymous `public` role |
| `mcpReservedConcurrency` | unset | when set, becomes the Lambda's reserved concurrency |

Lambda environment variables set by the stack: `WOS_GRAPH_MODE`,
`WOS_ZONES_TABLE`, `WOS_ASSETS_BUCKET`, `WOS_TOKENS_PARAM`, `WOS_MCP_PUBLIC`,
`WOS_ORIGIN_VERIFY_SECRET_ARN`, and `WOS_GRAPH_SECRET_ARN` (aura) or
`WOS_NEPTUNE_ENDPOINT` (neptune). The optional `WOS_RATE_LIMIT_PER_HOUR` is a
kill-switch lever: unset (the default) means no per-token in-handler rate
limit; set it directly on the Lambda (for example to 60) if a bill spikes —
no deploy path wires it in today.

Env vars carry secret **ARNs**, never values;
[services/shared/src/secrets.ts](../../services/shared/src/secrets.ts) resolves
them at Lambda cold start. Deploy-time secret references baked into templates
went stale once (July 2026 incident, PR #37); the only one left, kept by
design, is the `x-origin-verify` header value in the CloudFront config
([wos-web-stack.md](wos-web-stack.md)).

## Where to look next

- [services/mcp/src/handler.ts](../../services/mcp/src/handler.ts) — the
  handler: origin lock, token roles, per-request MCP server.
- [wos-web-stack.md](wos-web-stack.md) — the CloudFront distribution, the
  `mcp*` behavior, and the WAF rule.
- [infra/test/synth.test.ts](../test/synth.test.ts) — assertions covering the
  opt-in concurrency and the no-secret-embed rule.
