# Wandering OS infrastructure

This folder defines every piece of AWS infrastructure for Wandering OS — the field-data platform that moves events from an iOS capture app through a Kafka event bus into an S3 archive, a graph database, and a published trip website. It is written with the AWS CDK (Cloud Development Kit), a framework that lets you describe cloud resources as ordinary TypeScript code instead of hand-written templates. Running `cdk synth` compiles that code into CloudFormation templates — AWS's declarative deployment format — and a deploy applies those templates to the account.

**What it consumes:** a set of configuration flags read from CDK context (see [Configuration flags](#configuration-flags)), mostly from [cdk.json](cdk.json).
**What it produces:** ten CloudFormation stacks, all deployed to one AWS account in `us-east-1`, all named `Wos*Stack`.
**Commands:** `npm test` (synth tests, no AWS needed), `npm run typecheck`, `npm run synth` — all from this folder.

Two things the platform depends on are deliberately *not* in AWS: Kafka is Confluent Cloud (a hosted Kafka service), and the default graph database is Neo4j AuraDB (a hosted graph service). The stacks here hold the credentials and wiring to reach both.

## How it fits

![C4 container diagram of Wandering OS](../docs/diagrams/c4-containers.svg)

Diagram index, sources, and editable Lucid versions: [docs/diagrams](../docs/diagrams/README.md)

## How the app assembles

There is one factory function, `makeApp()` in [lib/app.ts](lib/app.ts), and both entry points use it:

- [bin/wos.ts](bin/wos.ts) — the CDK CLI entry point (configured in [cdk.json](cdk.json)) — calls `makeApp({})` with the account and region from the environment.
- [test/synth.test.ts](test/synth.test.ts) calls `makeApp()` — with the default context and with variants such as `graphMode: 'neptune'` — and asserts against the resulting templates.

Because tests and deploys run the exact same construction code, nothing can drift between what the tests check and what ships. The factory derives one typed `WosConfig` object from CDK context ([lib/config.ts](lib/config.ts)), then instantiates the ten stacks in dependency order — one stack per concern, matching the rows of PRD §5.1. Later stacks receive earlier stacks as typed constructor props: for example, the API stack receives the Core stack (buckets, tables), the Bus stack (Kafka secret, broker address), and the DNS stack (hosted zone, certificate). CDK turns those typed references into CloudFormation stack exports and imports, so cross-stack wiring is checked by the TypeScript compiler rather than by string matching at deploy time.

## The ten stacks

| Stack | Purpose | Details |
| --- | --- | --- |
| `WosDnsStack` | Route 53 (AWS DNS) hosted zone for `travel.michaelwheeler.ai`, plus the TLS certificate once `domainReady=true` | [docs/wos-dns-stack.md](docs/wos-dns-stack.md) |
| `WosCoreStack` | Permanent storage (three S3 buckets, three DynamoDB tables), the `/wos/tokens` parameter, and the cost controls | [docs/wos-core-stack.md](docs/wos-core-stack.md) |
| `WosBusStack` | Kafka credentials secret, the dead-letter queue, the `/wos/kafka/bootstrap` parameter, and the archiver consumer | [docs/wos-bus-stack.md](docs/wos-bus-stack.md) |
| `WosApiStack` | The public HTTP API `wos-api` the iOS app calls: produce, consume, privacy-zones, health | [docs/wos-api-stack.md](docs/wos-api-stack.md) |
| `WosGraphStack` | The graph-writer Kafka consumer, plus AuraDB credentials (default) or a Neptune Serverless cluster | [docs/wos-graph-stack.md](docs/wos-graph-stack.md) |
| `WosMcpStack` | The read-only MCP server Lambda friends' AI clients query (MCP is the Model Context Protocol, a standard for exposing tools to AI assistants) | [docs/wos-mcp-stack.md](docs/wos-mcp-stack.md) |
| `WosBotStack` | The responder Kafka consumer that answers `@bot` messages via the Anthropic API | [docs/wos-bot-stack.md](docs/wos-bot-stack.md) |
| `WosWebStack` | Blog bucket, CloudFront distribution, WAF (web application firewall), and the publisher and live-publisher Lambdas | [docs/wos-web-stack.md](docs/wos-web-stack.md) |
| `WosFlinkStack` | The Managed Service for Apache Flink stream-processing application `wos-stream-intelligence`; defined by CDK but started and stopped operationally | [docs/wos-flink-stack.md](docs/wos-flink-stack.md) |
| `WosCiStack` | GitHub OIDC identity provider and the `wos-github-deploy` role GitHub Actions assumes — no long-lived AWS keys | [docs/wos-ci-stack.md](docs/wos-ci-stack.md) |

A shared construct, [lib/kafka-consumer.ts](lib/kafka-consumer.ts), packages the repeated pattern of "a Lambda function consuming a Confluent Cloud topic": the function, one event-source mapping per topic (the AWS poller that reads Kafka and invokes the function), dead-letter wiring, and an offset-lag alarm. The Bus, Graph, and Bot stacks all use it.

## Configuration flags

All configuration enters as CDK context, parsed with validation and defaults by `configFrom()` in [lib/config.ts](lib/config.ts). The CDK CLI merges the context block in [cdk.json](cdk.json) with any `-c key=value` command-line flags.

| Flag | Default in code | Set in `cdk.json`? | Meaning |
| --- | --- | --- | --- |
| `kafkaMode` | `confluent` | yes (`confluent`) | Only `confluent` works. `selfhost` is specced in PRD §5.2 but throws "not implemented yet" at synth, on purpose — failing loudly beats deploying a half-configured bus. |
| `graphMode` | `aura` | yes (`aura`) | `aura` = Neo4j AuraDB reached over the internet, no VPC anywhere; `neptune` = Neptune Serverless inside a NAT-less VPC. |
| `confluentBootstrap` | `pending-signup.confluent.cloud:9092` (placeholder) | no — re-passed as `-c` on every deploy | The Confluent Kafka broker address. See the re-pass rule below. |
| `alertEmail` | `mbw@mbw.dev` | no | Receives budget and cost-anomaly notifications. |
| `budgetUsd` | `60` | no | Monthly AWS budget limit. |
| `githubRepo` | `mikewheel/basic_event_producer_ios` | no | The GitHub repository the CI deploy role trusts. |
| `mcpPublic` | `true` | yes (`true`) | Tokenless MCP requests are served under an anonymous `public` role with the same privacy scrubbing as `friend` — an explicit owner decision. |
| `domainName` | `travel.michaelwheeler.ai` | yes | Custom domain. The hosted zone always deploys. |
| `domainReady` | `false` | yes (`true`) | Gates the ACM (AWS Certificate Manager) certificate, CloudFront alias, and API custom domain, which can only be created after the domain's NS delegation is live. Real deploys read `true` from `cdk.json`; the synth tests exercise the code default `false` (and a `true` variant) because `makeApp()` in tests does not read `cdk.json`. |
| `mcpReservedConcurrency` | unset | no | Optional reserved-concurrency cap on the MCP Lambda. Off by default because a fresh AWS account cannot reserve below AWS's 10-unreserved-concurrency floor; the WAF rate rule is the front-line flood control. |

**The `confluentBootstrap` re-pass rule.** CDK context is not persisted anywhere server-side, so a deploy that omits `-c confluentBootstrap=...` would silently reset the broker address to the placeholder default and break every Kafka connection. The source of truth is `/wos/kafka/bootstrap` in SSM Parameter Store (AWS's key-value configuration store), seeded once at the first backend deploy. Every sanctioned deploy path reads it back and re-passes it as context: [../bootstrap/_common.sh](../bootstrap/_common.sh) (`kafka_bootstrap_ctx`) for bootstrap deploys, and [../.github/workflows/backend-deploy.yml](../.github/workflows/backend-deploy.yml) for dispatched deploys.

## FinOps guardrails

Cost discipline is enforced at synth time, not by review (PRD §16):

- **Tags.** `applyStandardTags()` in [lib/tags.ts](lib/tags.ts) adds `project` / `stack` / `env` tags to every stack and installs a CDK Aspect (a visitor that walks every resource during synthesis) that fails the synth if any resource is missing one. The synth test asserts the tags are present on every stack.
- **No NAT gateways, no MSK.** [test/synth.test.ts](test/synth.test.ts) asserts a count of zero NAT gateways and zero MSK (Amazon Managed Streaming for Apache Kafka) clusters across all ten stacks. Both are the classic always-on cost traps for this architecture; their absence is CI-blocking.
- **Budget and alarms.** The Core stack creates a $60/month AWS budget with notifications at 50/80/100 percent actual and 100 percent forecast, a Cost Explorer anomaly monitor with a $10 daily-alert threshold, and a CloudWatch billing alarm at $150 estimated charges that publishes to the cost-alerts SNS topic ([lib/core-stack.ts](lib/core-stack.ts)). The alarm duplicates the budget on purpose: budgets evaluate on a delay and the billing metric updates through a separate mechanism, so each backstops the other.

Any new always-on resource needs a cost-table entry per PRD §16.1 in the same PR.

## Lambda bundling

All Lambda functions are bundled with esbuild (a fast JavaScript bundler that CDK's `NodejsFunction` drives); the root `package.json` declares esbuild, so bundling runs locally with no Docker. `sharpLinuxBundling()` in [lib/bundling.ts](lib/bundling.ts) exists because the `sharp` image library ships native binaries per platform, and deploying from a Mac used to stage macOS binaries that crashed every Lambda at startup. It writes npm platform overrides (`os=linux`, `cpu=x64`, `libc=glibc`) into the staging directory before the install and fails the bundle if the Linux binary is missing, so the mistake breaks the deploy instead of production.

## How to test

```sh
cd infra && npm test
```

This runs [test/synth.test.ts](test/synth.test.ts) and [test/bundling.test.ts](test/bundling.test.ts) with Vitest. Synthesis happens entirely in memory — no AWS credentials, no Docker, no network. The same tests run in `npm test --workspaces` from the repo root. `npm run typecheck` type-checks, and `npm run synth` (`cdk synth --quiet`) must be green before any commit — that is a repo convention from [../CLAUDE.md](../CLAUDE.md).

## How deploys happen

- **Steady state:** every change deploys through CI on merge to `main`. The workflows assume the `wos-github-deploy` IAM role via GitHub's OIDC federation (OpenID Connect — GitHub proves the workflow's identity to AWS with a short-lived token, so no AWS keys live in GitHub).
- **First deploy or break-glass:** the `just bootstrap-*` recipes, documented in [../docs/GETTING_STARTED.md](../docs/GETTING_STARTED.md) and implemented in [../bootstrap/](../bootstrap/).
- **Never hand-run `cdk deploy`.** There is deliberately no recipe for it, for two reasons: the bootstrap scripts include an account guard that a bare CLI run would skip, and only the sanctioned paths re-pass `confluentBootstrap` from SSM — a hand-run deploy that omits the flag reverts the broker address to the placeholder and breaks the event bus. The one documented exception is re-enabling the MCP concurrency backstop after an account quota raise (`npx cdk deploy WosMcpStack -c mcpReservedConcurrency=25`, see [../docs/GETTING_STARTED.md](../docs/GETTING_STARTED.md)).

## Where to look next

Per-stack deep dives live in [docs/](docs/). The system-wide picture, including the event contract and the Kafka topics, is in [../docs/PRD.md](../docs/PRD.md) (§2–§3 for the architecture, §5.1 for the stack list, §16 for the FinOps rules).
