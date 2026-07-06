# WosBotStack — the @bot responder

WosBotStack runs the trail bot. When the text of a note captured on a trip
starts with `@bot`, this stack's Lambda picks the job up from Kafka, gathers recent trip
context from the graph database (plus the photo, if one was attached), asks
Claude — Anthropic's language model — for an answer, and sends the reply back
into the platform as an ordinary event. It is one CDK stack (a TypeScript
program that compiles to one AWS CloudFormation stack — a group of cloud
resources deployed as a unit), defined in
[infra/lib/bot-stack.ts](../lib/bot-stack.ts).

The full flow is integration-tested; it has not yet been exercised in
production. As of July 2026 no `@bot` job has been produced in the live
account and the responder Lambda has never been invoked there.

![WosBotStack diagram](../../docs/diagrams/stack-bot.svg)

Diagram index, sources, and editable Lucid versions: [docs/diagrams](../../docs/diagrams/README.md)

## How it fits

Kafka is the platform's event bus: a durable publish-subscribe log where each
named stream is a topic. Upstream, the graph-writer service re-produces any
incoming event that triggers the bot (text starting with `@bot`,
case-insensitive) onto the topic `wos.bot.jobs.v1`
([services/graph-writer/src/writer.ts](../../services/graph-writer/src/writer.ts)).
This stack consumes that topic. Downstream, the reply leaves along two paths:
as a new event via `POST /v1/produce` (the same ingest endpoint the iOS app
uses, owned by WosApiStack) and as an item in the inbox DynamoDB table, which
the phone polls to show the reply as a card.

| Direction | Resource | Purpose |
| --- | --- | --- |
| In (Kafka) | topic `wos.bot.jobs.v1`, consumer group `wos-responder` | bot jobs, batches of 10 |
| Reads | AuraDB graph (WosGraphStack secret) | recent trip context for the prompt |
| Reads | Assets bucket (S3, WosCoreStack) | fetch the asked-about photo, downscale it with `sharp` |
| Reads | Zones table (DynamoDB, WosCoreStack) | privacy zones — in-zone coordinates never reach the model |
| Calls | Anthropic API (external) | the model call; key in the `AnthropicApiKey` secret |
| Out (HTTP) | `POST /v1/produce` with the `OwnerToken` bearer | the `bot_reply` event |
| Writes | Inbox table (DynamoDB, WosCoreStack) | reply card for the phone, daily-cap counter |
| Out (SQS) | `wos-events-dlt` queue (WosBusStack) | failed batches, for triage |

Build and test: `cd infra && npm install && npm test` plus `npm run synth`
(both run without AWS credentials); the handler's unit tests run with
`npm test --workspaces` from the repo root. Deploys ship via CI on merge to
`main`; first-time and break-glass deploys use `just bootstrap-*` (see
[docs/GETTING_STARTED.md](../../docs/GETTING_STARTED.md)).

## What the stack creates

- **`AnthropicApiKey` secret** (Secrets Manager): created with a placeholder
  value; paste the real API key in after the first deploy. Real credentials
  never live in the repo or in CDK context.
- **`OwnerToken` secret** (Secrets Manager): the bot's own bearer token for
  `POST /v1/produce`. `just bootstrap-responder-token` mints it, stores the
  raw value in this secret, and registers its SHA-256 hash in the
  `/wos/tokens` registry.
- **`Responder`**, built from the reusable
  [KafkaConsumer construct](../lib/kafka-consumer.ts): one Lambda (Node.js 22,
  1024 MB, 2-minute timeout, entry
  [services/responder/src/handler.ts](../../services/responder/src/handler.ts))
  plus one Kafka event source mapping — the AWS-managed poller that reads the
  topic and invokes the Lambda. Mapping settings: topic `wos.bot.jobs.v1`,
  consumer group `wos-responder`, batch size 10, start from the earliest
  retained record (`TRIM_HORIZON`), `BASIC_AUTH` against the Confluent Cloud
  secret, failures routed to the `wos-events-dlt` SQS queue.
- **`OffsetLag` alarm** (CloudWatch): fires when the consumer falls more than
  1000 records behind for six consecutive 5-minute periods.
- **IAM grants**: read/write on the inbox table; read on the zones table, the
  assets bucket, and the AnthropicApiKey, OwnerToken, graph, and Kafka
  secrets; send on the dead-letter queue. In `graphMode=neptune` the role gets
  read-only `neptune-db` actions instead of the Aura secret.
- **Outputs**: `AnthropicSecretArn`, `OwnerTokenSecretArn` — the ARNs to fill
  after the first deploy.

The image library `sharp` ships native binaries, so it is npm-installed into
the bundle rather than inlined; [infra/lib/bundling.ts](../lib/bundling.ts)
pins that install to the Lambda's linux-x64 target, so deploying from a Mac
needs no Docker.

## The reply goes through the front door

A project invariant: the Kafka topic `wos.events.v1` is the only path between
ingest and consumers, and events are the only write path. The responder has
network reach to write to Kafka or the graph directly — it deliberately does
neither. Instead it POSTs the reply to `/v1/produce`, authenticating with its
own owner-role bearer token from the `OwnerToken` secret
([infra/lib/bot-stack.ts](../lib/bot-stack.ts)). The reply therefore becomes a
normal `bot_reply` event: archived to S3, written to the graph, picked up by
the live-publisher, and replayable with `just replay`, exactly like an event
from the phone. No consumer needs a special case for bot output.

Two guards bound the blast radius of a public-facing LLM feature:

- `WOS_BOT_DAILY_CAP=30` — at most 30 replies per day, tracked by a counter in
  the inbox table.
- Privacy: the responder reads the zones table so coordinates inside a privacy
  zone never appear in the prompt, and the system prompt forbids repeating raw
  GPS coordinates in the reply.

Duplicate Kafka deliveries converge on the event side: the reply's event id is
deterministic, so re-running a job re-produces the same event and the ingest
endpoint reports it as a duplicate. The inbox write does not converge — each
delivery puts the reply card under a fresh sort key
([services/responder/src/emit.ts](../../services/responder/src/emit.ts)), so a
redelivered job can show the same reply twice on the phone. Known issue as of
July 2026.

## Configuration

Environment variables set by the stack: `WOS_GRAPH_MODE`, `WOS_PRODUCE_URL`
(the WosApiStack endpoint plus `/v1/produce`), `WOS_OWNER_TOKEN_SECRET_ARN`,
`WOS_INBOX_TABLE`, `WOS_ASSETS_BUCKET`, `WOS_ANTHROPIC_SECRET_ARN`,
`WOS_BOT_DAILY_CAP=30`, `WOS_ZONES_TABLE`, and `WOS_GRAPH_SECRET_ARN` (aura)
or `WOS_NEPTUNE_ENDPOINT` (neptune). The optional `WOS_MODEL` overrides the
code-default model (`claude-sonnet-5`,
[services/responder/src/provider.ts](../../services/responder/src/provider.ts)).

Env vars carry secret **ARNs**, never values;
[services/shared/src/secrets.ts](../../services/shared/src/secrets.ts)
resolves them into `ANTHROPIC_API_KEY`, `WOS_OWNER_TOKEN`, and the graph and
Kafka credentials at Lambda cold start.

After the first deploy, two secrets need manual filling: `AnthropicApiKey`
(`just bootstrap-secrets` prompts for the real key) and `OwnerToken`
(`just bootstrap-responder-token`).

## Where to look next

- [services/responder/src/handler.ts](../../services/responder/src/handler.ts)
  — job parsing, context assembly, the model call, reply emission.
- [infra/lib/kafka-consumer.ts](../lib/kafka-consumer.ts) — the shared
  Lambda-plus-event-source-mapping construct and its alarm.
- [wos-mcp-stack.md](wos-mcp-stack.md) and [wos-web-stack.md](wos-web-stack.md)
  — the other friend-facing surfaces, which share the same privacy rules.
