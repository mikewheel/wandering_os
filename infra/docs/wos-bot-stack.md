# WosBotStack

Answers trail notes that start with `@bot`. One Lambda reads jobs from Kafka, gathers trip context from the graph, asks Claude, and posts the reply back as an event. Source: [lib/bot-stack.ts](../lib/bot-stack.ts).

![Job path with the sign-in to Anthropic, reply path and secrets of the responder](../../docs/diagrams/stack-bot.svg)

## How a reply is made

1. The graph-writer sees text starting with `@bot` and publishes a job to `wos.bot.jobs.v1`.
2. The responder ([services/responder](../../services/responder/README.md)) ends the job if the note was deleted meanwhile. Otherwise it loads recent trip context from the graph, and the photo from S3 if the note has one. Coordinates inside privacy zones are removed.
3. It calls the Anthropic API, which it [signs in to](#signing-in-to-anthropic) as its IAM role.
4. It posts a `bot_reply` event to `POST /v1/produce`, so the reply is archived, graphed and published like any other event.
5. It writes the reply to the inbox table, which the phone polls.

A job delivered twice produces the same reply event id and overwrites the same inbox row.

## Resources

| Logical name | Service | Details |
| --- | --- | --- |
| `Responder` | [`KafkaConsumer`](wos-bus-stack.md#kafkaconsumer) | 1024 MB, 2 min, batch size 10, group `wos-responder` |
| `OwnerToken` | Secrets Manager | The responder's own bearer token for `/v1/produce`; `just bootstrap-responder-token` fills it |
| `MintAnthropicIdentityToken` | IAM policy on the responder's role | Lets the role request the token it signs in to Anthropic with |

## Signing in to Anthropic

The responder signs in as its IAM role. It asks AWS STS for a signed JWT that names the role, and Anthropic exchanges that JWT for a short-lived access token ([workload identity federation](https://platform.claude.com/docs/en/manage-claude/workload-identity-federation)). [services/responder](../../services/responder/README.md#signing-in-to-anthropic) describes the requests. Three things outside the function make the exchange work:

| Where | What | Set up |
| --- | --- | --- |
| AWS account | Outbound web identity federation is enabled, which gives the account a token issuer URL | By hand, once: IAM → Account settings ([GETTING_STARTED §4.8](../../docs/GETTING_STARTED.md#48-connect-the-responder-to-anthropic)) |
| This stack | The policy `MintAnthropicIdentityToken`, and the four IDs in the function's environment | By CDK, on every deploy |
| Anthropic organization | An issuer for the account's issuer URL, a service account, and a federation rule that admits the responder's role ARN | By hand in the Claude Console ([GETTING_STARTED §3.3 and §4.8](../../docs/GETTING_STARTED.md#48-connect-the-responder-to-anthropic)) |

The policy allows `sts:GetWebIdentityToken` under four conditions, which together describe the one request the responder makes:

| Condition | Value |
| --- | --- |
| `sts:IdentityTokenAudience` | `https://api.anthropic.com` and no other audience |
| `sts:SigningAlgorithm` | `RS256` |
| `sts:DurationSeconds` | 300 at most |
| `lambda:SourceFunctionArn` | The responder function, so the role's credentials get no token from anywhere else |

The policy is a resource of its own. The function waits for its role's default policy, so a statement there that names the function's ARN would be a dependency cycle.

**The federation rule names the role's ARN.** CloudFormation derives the role's name from the stack name and the logical ID `ResponderFnServiceRole7AFDCBB1`. Renaming the role, or moving the function in the construct tree, creates a new role that Anthropic refuses. [test/bot-stack.test.ts](../test/bot-stack.test.ts) fails when the logical ID changes. If the role has to change, deploy, then set the rule's subject to the new ARN, which is the stack output `ResponderRoleArn`.

## Configuration

| Variable | Purpose |
| --- | --- |
| `WOS_PRODUCE_URL` | Where replies are posted |
| `WOS_BOT_DAILY_CAP` (`30`) | Maximum replies per day, counted in the inbox table |
| `WOS_MODEL` | Optional. Overrides the model in [provider.ts](../../services/responder/src/provider.ts), `claude-sonnet-5`. |
| `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`, `ANTHROPIC_SERVICE_ACCOUNT_ID`, `ANTHROPIC_WORKSPACE_ID` | The federation rule, and the organization, service account and workspace it names. They come from the `anthropic*` context keys in [cdk.json](../cdk.json) and are identifiers, which grant nothing |
| `WOS_OWNER_TOKEN_SECRET_ARN` | ARN of the owner token secret |
| `WOS_GRAPH_MODE`, `WOS_GRAPH_SECRET_ARN` or `WOS_NEPTUNE_ENDPOINT` | Graph connection |
| `WOS_INBOX_TABLE`, `WOS_LEDGER_TABLE`, `WOS_ASSETS_BUCKET`, `WOS_ZONES_TABLE` | Storage |

## Outputs

- `OwnerTokenSecretArn`
- `ResponderRoleArn`: the role ARN that the Anthropic federation rule admits

## Permissions

The responder can read and write the inbox table, read the ledger, the zones table and the assets bucket, read its owner token secret and the graph and Confluent secrets, send to `wos-events-dlt`, and request an identity token for Anthropic. In Neptune mode it can connect to the cluster and read.
