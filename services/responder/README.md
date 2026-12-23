# Responder

A Lambda function that answers messages starting with `@bot`. It collects the recent events of the trip, asks Claude for a short reply, and sends that reply to the phone as a normal event. `@bot interview` asks the user about a gap in their trip record, without calling a model.

![A bot message from Kafka to Claude and back to the phone](../../docs/diagrams/ai-bot-llm.svg)

## Entry point

`handler` in [src/handler.ts](src/handler.ts) decodes the Kafka batch and logs a `batch` line with its event ids, [confirms the sign-in to Anthropic](#the-sign-in-check), and calls `respond` in [src/respond.ts](src/respond.ts) for each job. The job is the envelope of the asking event. Each job logs `job processed` with its `outcome` and the `replyEventId` of the reply it sent, or `record failed` before the error is thrown. [OBSERVABILITY.md](../../docs/OBSERVABILITY.md#following-one-event) lists the fields.

| | |
|---|---|
| Trigger | `wos.bot.jobs.v1`, consumer group `wos-responder`. The [graph-writer](../graph-writer/README.md) puts jobs there |
| Reads | Graph database, ledger table (deletes), zones table, assets bucket (the photo) |
| Calls | Anthropic Messages API. AWS STS, for the token it [signs in](#signing-in-to-anthropic) with |
| Writes | `bot_reply` event through `POST /v1/produce`; inbox table |
| On failure | The batch is retried, then its metadata goes to the SQS queue `wos-events-dlt` |

## How a reply is made

1. `parseTrigger` ([trigger.ts](src/trigger.ts)) picks the mode: `reply` or `interview`. `bot_reply` events are skipped, so the bot cannot answer itself.
2. `isDeleted` looks the question up in the ledger table. If it was deleted while the job waited, by itself or with its trip, the job ends.
3. `reserveDailySlot` ([cap.ts](src/cap.ts)) adds one to the day's counter. When the cap is reached the job ends. The first message of the day over the cap gets a fixed reply that says so; later ones get none.
4. [trip.ts](src/trip.ts) reads the trip and its last 20 events from the graph. An event without coordinates takes the place of the fix it is anchored to, the nearest in time when overlapping graph writes left it several.
5. Coordinates inside privacy zones are removed or masked, because the reply is published.
6. `renderContext` ([context.ts](src/context.ts)) writes one line per event and drops the oldest lines beyond 16,000 characters.
7. If the message has a photo, [images.ts](src/images.ts) fetches it, rotates it upright and shrinks it to at most 1,568 pixels.
8. [provider.ts](src/provider.ts) calls the model.
9. [emit.ts](src/emit.ts) sends the reply.

The context looks like this:

```
Trip: SF · Jun–Jul 2026 (live) — started 2026-06-27

Recent captures (oldest first):
[13:26 photo] "Tiny shop" @ 37.762,-122.435

Latest message from Mike:
[13:55 photo] "@bot what do you think of this place?" @ 37.760,-122.431
```

### The model call

| Setting | Value |
|---|---|
| Model | `claude-sonnet-5`, or `WOS_MODEL` |
| API version | `2026-10-21`, the default of `@anthropic-ai/sdk` 1.x. It rejects `temperature`, `top_p` and `top_k` |
| System prompt | `SYSTEM_PROMPT` in [respond.ts](src/respond.ts): 2–5 sentences, only facts from the events and image, no raw coordinates |
| User message | The image block, if any, then the context as text |
| `max_tokens` | 600 |
| `thinking` | Disabled. Thinking tokens count toward `max_tokens` and could use up the reply. `claude-sonnet-5-5` rejects this setting, so `WOS_MODEL` can name it only after a code change |

A response without text throws, so the job is retried. `ReplyProvider` is the interface to implement for another model host.

### Sending the reply

The reply goes to two places:

- **`POST /v1/produce`**, with the responder's own owner token. The reply is archived, graphed and published like any other event. `meta.replyTo` holds the id of the question.
- **The inbox table**, as an `INBOX` row that expires after 30 days. The app reads it through `GET /v1/consume`.

## Signing in to Anthropic

The function signs in as its own IAM role through [workload identity federation](https://platform.claude.com/docs/en/manage-claude/workload-identity-federation), which the SDK runs whenever it needs an access token:

1. [federation.ts](src/federation.ts) calls `sts:GetWebIdentityToken` on the STS endpoint of the function's region. AWS returns a JWT signed by the account's issuer, with the role's ARN as its subject.
2. The SDK posts the JWT to `https://api.anthropic.com/v1/oauth/token`, with the IDs of the federation rule, the organization, the service account and the workspace.
3. Anthropic checks the JWT against the rule and returns an access token for the service account. The rule limits the token to model requests in one workspace.
4. The SDK sends the access token as `Authorization: Bearer` and keeps it in memory until it is about to expire.

| | |
|---|---|
| Identity token | Audience `https://api.anthropic.com`, RS256, valid for 300 seconds. Anthropic accepts each one once, so every exchange asks STS for a new one |
| Access token | Valid for 600 seconds, which the rule sets. A cold start or an expired token adds one STS call and one exchange to the next request |
| Timeouts | 10 seconds for the STS call and 10 seconds for the exchange |
| Refused exchange | Anthropic answers 401 "Authentication failed" whatever the cause. The Console lists the cause of each attempt under [Workload identity → History](https://platform.claude.com/keys/workload-identity?tab=history) |

### The sign-in check

A reply slot is reserved before the model call, and every retry of a job reserves another. A sign-in that Anthropic refuses would use up the day's 30 slots on jobs that cannot be answered. So a container confirms its sign-in before it parses a job, at its first invocation and again after a job fails on the sign-in ([signin.ts](src/signin.ts)):

- **The check** lists one model through the client that makes the model calls. The request is free and passes every step of the sign-in. Its access token stays in the client, so the first reply needs no second exchange.
- **On success** the function logs `anthropic sign-in confirmed` with the federation rule, the service account, and the organization and workspace that served the request. Later invocations of the container skip the check.
- **On failure** the function logs `anthropic sign-in failed` and the invocation fails with no slot reserved. That holds for every job in the batch, `@bot interview` included, which needs no model. The batch is retried, and every invocation runs the check again until it passes. A batch that uses up its retries goes to the dead-letter queue.
- **A failure during a job.** In a warm container the SDK renews the access token during a model call, about every 10 minutes, after the job has reserved its slot. A renewal that fails there, or a token the API refuses, fails the job with its slot spent. The function logs `anthropic sign-in failed` for the job, and the container's next invocation, usually the job's retry, runs the check before it reserves anything.

The failure log has these fields:

| Field | Meaning |
|---|---|
| `step` | `aws-identity-token` (STS issued no token), `token-exchange` (Anthropic refused or did not answer the exchange) or `api-request` (the access token was issued and the request made with it failed) |
| `status`, `requestId` | HTTP status and request ID of that step, from STS or Anthropic. The `requestId` of `job processed` is the produce request's |
| `federationRuleId`, `serviceAccountId`, `workspaceId` | The IDs the function signed in with |
| `action` | What to check |
| `error` | The error message |

An empty batch runs the check and nothing else, which tests the sign-in of a deployed function without a `@bot` message:

```bash
aws lambda invoke --function-name <ResponderFn name> \
  --cli-binary-format raw-in-base64-out --payload '{"records":{}}' /dev/null
```

The result is a `batch` line with `count: 0` and one of the two sign-in lines in the function's log group. A container that has passed the check skips it until a job fails on the sign-in, and logs only the `batch` line; a deploy replaces every container.

## Duplicates and spend

| Concern | Handling |
|---|---|
| The same job delivered twice | The reply's event id is a hash of the question's id, so the API answers `duplicate: true` with the original `seq`. The inbox row uses that `seq` as its key and is overwritten |
| Retry loops | The daily slot is reserved before the model call, so every attempt counts against the cap |
| A sign-in that fails | The [sign-in check](#the-sign-in-check) fails the invocation before a slot is reserved. A renewal refused during a model call spends that job's slot, and the retries go through the check first |
| Bot loops | `bot_reply` events are skipped here and in the graph-writer |

The cap is 30 jobs per UTC day, counted in `BOTCAP` / `<date>` in the inbox table. The same row remembers which message was told about the cap. Interview questions use a slot too.

## Interview mode

[gaps.ts](src/gaps.ts) scans the whole trip and asks about the largest gap that has not been asked about:

> You went quiet between the photo "Ferry building" at 11:04 and the note "Ramen was worth it" at 13:40 — where did those 2 h 36 min go?

| | |
|---|---|
| A gap is | More than 90 minutes without events, or more than 2 km between two positions with nothing captured between them |
| Ignored | Silence between `trip_pause` and `trip_resume`, and distance covered by a `workout` |
| Already asked | Found from `gapStart` and `gapEnd` on earlier replies, in both the graph and the inbox. The inbox covers replies that have not reached the graph |

With no trip or no gaps left, the user gets a fixed message that says so.

## Configuration

Set in [infra/lib/bot-stack.ts](../../infra/lib/bot-stack.ts).

| Variable | Meaning |
|---|---|
| `ANTHROPIC_FEDERATION_RULE_ID` | Anthropic federation rule that admits the function's role. Required |
| `ANTHROPIC_ORGANIZATION_ID` | Anthropic organization that owns the rule. Required |
| `ANTHROPIC_SERVICE_ACCOUNT_ID` | Service account the rule signs the role in as |
| `ANTHROPIC_WORKSPACE_ID` | Workspace the requests are billed to |
| `WOS_MODEL` | Model id. Defaults to `claude-sonnet-5`; the stack leaves it unset |
| `WOS_BOT_DAILY_CAP` | Jobs per UTC day, default 30 |
| `WOS_PRODUCE_URL` | Full URL of `/v1/produce` |
| `WOS_OWNER_TOKEN_SECRET_ARN` | Secret with the responder's owner token, created with `just mint-token` |
| `WOS_INBOX_TABLE` | Inbox table, which also holds the daily counter |
| `WOS_LEDGER_TABLE` | Ledger table, which holds the deletes |
| `WOS_ZONES_TABLE` | Privacy zones table |
| `WOS_ASSETS_BUCKET` | Attachments bucket |
| `WOS_GRAPH_MODE` | `aura` (default) or `neptune` |
| `WOS_GRAPH_SECRET_ARN` | Secret with the AuraDB address and credentials |
| `WOS_NEPTUNE_ENDPOINT` | Cluster endpoint, in `neptune` mode |

## Tests

```bash
npm test --workspace services/responder
```

The tests need no Anthropic credential and no AWS account. [test/trip.int.test.ts](test/trip.int.test.ts) needs Docker or `WOS_GRAPH_URI`; everything else external is replaced.

| Test | Checks |
|---|---|
| [test/trip.int.test.ts](test/trip.int.test.ts) | An event with two anchors counts once among the last events, at the place of the nearer fix, against a Neo4j container |
| [test/provider.test.ts](test/provider.test.ts) | The exact model request and the options the client is built with, against a stub of the SDK |
| [test/provider.wire.test.ts](test/provider.wire.test.ts) | The HTTP requests the real SDK sends for the token exchange and the model call, against the stand-in for `api.anthropic.com` in [test/fake-anthropic.ts](test/fake-anthropic.ts) |
| [test/federation.test.ts](test/federation.test.ts) | The STS request and the timeouts |
| [test/signin.test.ts](test/signin.test.ts) | The sign-in check, that a failed check writes nothing to the daily counter, and that the retries of a job whose renewal was refused reserve no slot. It runs the handler, the real SDK and the cap code together |
| [test/handler.test.ts](test/handler.test.ts) | A repeated job leaves one inbox row. The handler logs the batch, confirms the sign-in before it parses a job, and logs the error of a failed job before it hands it to the gate. The deployed entry point, loaded as in a new container, confirms the sign-in on an empty batch, stops a job at the check when the exchange is refused, and stops at startup without the federation IDs |
