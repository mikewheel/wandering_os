# Infrastructure

AWS CDK (TypeScript) code for everything Wandering OS runs in AWS: eleven CloudFormation stacks in one account, region `us-east-1`. Two services live outside AWS and are reached over the internet with credentials held here: the Kafka cluster (Confluent Cloud, Basic), defined in Terraform in [confluent/](confluent/README.md), and the graph database (Neo4j AuraDB).

![Containers: capture flow, consumer fan-out, reader flow and bot loop](../docs/diagrams/c4-containers.svg)

## Entry points

1. `npm run synth` runs `cdk synth`, which runs [bin/wos.ts](bin/wos.ts) (set in [cdk.json](cdk.json)).
2. [bin/wos.ts](bin/wos.ts) calls `makeApp()` in [lib/app.ts](lib/app.ts) with the account and region from the environment.
3. `makeApp()` reads the context keys through `configFrom()` in [lib/config.ts](lib/config.ts) and constructs the stacks in dependency order. Later stacks receive earlier ones as typed props.
4. [test/synth.test.ts](test/synth.test.ts) and [test/bot-stack.test.ts](test/bot-stack.test.ts) call the same `makeApp()` and assert on the templates.

## Stacks

| Stack | Holds | Depends on |
| --- | --- | --- |
| [WosDnsStack](docs/wos-dns-stack.md) | Route 53 zone and TLS certificate | none |
| [WosCoreStack](docs/wos-core-stack.md) | S3 buckets, DynamoDB tables, token list, budget and cost alerts | none |
| [WosBusStack](docs/wos-bus-stack.md) | Kafka credentials, dead-letter queue, archiver | Core |
| [WosGraphStack](docs/wos-graph-stack.md) | Graph credentials (or a Neptune cluster), graph-writer | Core, Bus |
| [WosMcpStack](docs/wos-mcp-stack.md) | MCP server for AI clients | Core, Graph |
| [WosWebStack](docs/wos-web-stack.md) | CloudFront with the site's security headers, site bucket, WAF, publisher, live-publisher and its one-minute schedule | Dns, Core, Bus, Graph, Mcp |
| [WosApiStack](docs/wos-api-stack.md) | HTTP API the phone calls | Dns, Core, Bus, Web |
| [WosBotStack](docs/wos-bot-stack.md) | `@bot` responder | Core, Bus, Graph, Api |
| [WosFlinkStack](docs/wos-flink-stack.md) | Managed Flink application | Core, Bus |
| [WosCiStack](docs/wos-ci-stack.md) | GitHub OIDC provider and deploy role | Core, Graph |
| [WosObservabilityStack](docs/wos-observability-stack.md) | CloudWatch dashboard `wos-overview` and the saved Logs Insights query `WosTrace` | Core, Bus, Graph, Mcp, Web, Api, Bot |

## Helpers in `lib/`

| File | Provides |
| --- | --- |
| [config.ts](lib/config.ts) | `configFrom()`: validates context and fills defaults into a `WosConfig` |
| [tags.ts](lib/tags.ts) | `applyStandardTags()`: adds the `project`, `stack` and `env` tags and fails synth when one is missing. Call it last in every stack. |
| [logging.ts](lib/logging.ts) | `lambdaLogGroup()`: a log group with one-month retention. Every Lambda needs one. |
| [bundling.ts](lib/bundling.ts) | `NODE_RUNTIME`: the Node.js runtime of the project's functions. `sharpLinuxBundling()`: bundling options for Lambdas that use `sharp` |
| [kafka-consumer.ts](lib/kafka-consumer.ts) | `KafkaConsumer`: Lambda, one event-source mapping per topic, dead-letter wiring and lag alarm. See [WosBusStack](docs/wos-bus-stack.md#kafkaconsumer). |

## Configuration

CDK context keys, from [cdk.json](cdk.json) or `-c key=value`:

| Key | Code default | `cdk.json` | Effect |
| --- | --- | --- | --- |
| `confluentBootstrap` | placeholder host | | Kafka bootstrap server |
| `graphMode` | `aura` | `aura` | `neptune` builds a VPC and a Neptune Serverless cluster |
| `kafkaMode` | `confluent` | `confluent` | `selfhost` throws at synth |
| `domainName` | `travel.michaelwheeler.ai` | same | Site domain; the API uses `api.<domainName>` |
| `domainReady` | `false` | `true` | Creates the certificate, the aliases and the API custom domain |
| `mcpPublic` | `true` | `true` | Serves MCP requests that carry no token |
| `mcpReservedConcurrency` | unset | | Reserved concurrency for the MCP Lambda |
| `githubRepo` | set in [config.ts](lib/config.ts) | | Repository the deploy role trusts |
| `alertEmail` | `mbw@mbw.dev` | | Receives budget, anomaly and billing alerts |
| `budgetUsd` | `60` | | Monthly AWS budget |
| `anthropicFederationRuleId`, `anthropicOrganizationId`, `anthropicServiceAccountId`, `anthropicWorkspaceId` | none | set | The IDs the responder [signs in to Anthropic](docs/wos-bot-stack.md#signing-in-to-anthropic) with. Synth fails when one is missing |

**Every `cdk deploy` must pass `-c confluentBootstrap=<server>`.** Context is not stored in AWS, so a deploy without it points every consumer at the placeholder. The value lives in the SSM parameter `/wos/kafka/bootstrap`. `backend-deploy.yml` and `kafka_bootstrap_ctx` in [bootstrap/_common.sh](../bootstrap/_common.sh) read it and pass it on.

Lambda environment variables hold secret ARNs. [services/shared/src/secrets.ts](../services/shared/src/secrets.ts) fetches the values at cold start, so rotating a secret takes one write and no deploy.

## Commands

Run from the repo root. None of these need AWS credentials or Docker.

```sh
npm run synth --workspace infra
npm test --workspace infra
npm run typecheck --workspace infra
```

`cdk synth` must pass before a commit.

## Deploying

- Routine changes: `gh workflow run backend-deploy.yml --ref main`.
- First deploy, or recovery when CI is broken: the scripts in [bootstrap/](../bootstrap/README.md), which check the AWS account and pass the Kafka address.

### AWS account and CI role

The private repo `mikewheel/cloud-account-foundry` provisions the account from its manifest `projects/wandering_os.yaml`. Its *Deploy AWS Foundation* workflow:

1. creates the AWS account;
2. runs `cdk bootstrap` in it;
3. deploys `WosCiStack`, which creates the GitHub OIDC provider and the `wos-github-deploy` role;
4. sets the `WOS_DEPLOY_ROLE` variable on this repo to that role's ARN.

Step 3 deploys `WosCiStack` alone, so the stacks it reads from must already exist: Core, Bus and Graph. On an empty account, `just bootstrap-deploy-core` creates all four. To repeat steps 2 to 4 for this repo only, dispatch `bootstrap_downstream_cdk.yaml` in the foundry.

## Cost guardrails

Idle AWS cost is about $8 a month: WAF $6, Secrets Manager $1.60 for four secrets, Route 53 $0.50. Outside AWS, AuraDB Professional is about $66 a month and Confluent Basic a few dollars. Flink adds about $5.30 a day while it runs.

| Guardrail | Enforced by |
| --- | --- |
| `project`, `stack` and `env` tags on every stack | [tags.ts](lib/tags.ts) and the synth test |
| No NAT gateways and no MSK | synth test |
| One-month log retention on every Lambda | synth test |
| $60 budget, $10 anomaly alert, $150 billing alarm | [WosCoreStack](docs/wos-core-stack.md#cost-controls) |

A new always-on resource needs a row in the cost table in [PRD §16.1](../docs/PRD.md) in the same PR.

## Lambda bundling

`NodejsFunction` bundles each handler with esbuild, which runs locally without Docker. Every function of the project runs on `NODE_RUNTIME` from [lib/bundling.ts](lib/bundling.ts), which the synth test checks, and esbuild compiles for that version. CDK sets the runtime of its own [helper Lambda](docs/wos-ci-stack.md#the-helper-lambda) in WosCiStack.

- **`sharp`** ships a native binary per platform, so `sharpLinuxBundling()` installs the linux-x64 build into the bundle on any host and fails the build if that binary is missing. Pass `nodeModules: ['sharp']` to `KafkaConsumer`, or wrap the bundling options of a `NodejsFunction`.
- **The AWS SDK** comes from the Lambda runtime, at a version AWS chooses. `bundleAwsSdk: true` on a `KafkaConsumer` bundles the version in `package-lock.json`. The responder sets it, because its sign-in to Anthropic needs an STS operation that older SDK versions lack.

## Adding a stack

1. Create `lib/<name>-stack.ts` and call `applyStandardTags(this)` at the end of the constructor.
2. Construct it in `makeApp()` and add it to the `WosApp` interface.
3. Add the stack to `templates` and to the tag test in [test/synth.test.ts](test/synth.test.ts), with assertions of its own, and add a page in [docs/](docs/README.md).
4. Put each new Lambda function or alarm on the dashboard in [WosObservabilityStack](docs/wos-observability-stack.md#adding-a-function-or-an-alarm). The synth tests fail until it is there.
