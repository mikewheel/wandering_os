# WosBotStack

Answers trail notes that start with `@bot`. One Lambda reads jobs from Kafka, gathers trip context from the graph, asks Claude, and posts the reply back as an event. Source: [lib/bot-stack.ts](../lib/bot-stack.ts).

![Job path, reply path and secrets of the responder](../../docs/diagrams/stack-bot.svg)

## How a reply is made

1. The graph-writer sees text starting with `@bot` and publishes a job to `wos.bot.jobs.v1`.
2. The responder ([services/responder](../../services/responder/README.md)) loads recent trip context from the graph, and the photo from S3 if the note has one. Coordinates inside privacy zones are removed.
3. It calls the Anthropic API.
4. It posts a `bot_reply` event to `POST /v1/produce`, so the reply is archived, graphed and published like any other event.
5. It writes the reply to the inbox table, which the phone polls.

A job delivered twice produces the same reply event id and overwrites the same inbox row.

## Resources

| Logical name | Service | Details |
| --- | --- | --- |
| `Responder` | [`KafkaConsumer`](wos-bus-stack.md#kafkaconsumer) | 1024 MB, 2 min, batch size 10, group `wos-responder` |
| `AnthropicApiKey` | Secrets Manager | Created with a placeholder; `just bootstrap-secrets` fills it |
| `OwnerToken` | Secrets Manager | The responder's own bearer token for `/v1/produce`; `just bootstrap-responder-token` fills it |

## Configuration

| Variable | Purpose |
| --- | --- |
| `WOS_PRODUCE_URL` | Where replies are posted |
| `WOS_BOT_DAILY_CAP` (`30`) | Maximum replies per day, counted in the inbox table |
| `WOS_MODEL` | Optional. Overrides the model in [provider.ts](../../services/responder/src/provider.ts), `claude-sonnet-5`. |
| `WOS_ANTHROPIC_SECRET_ARN`, `WOS_OWNER_TOKEN_SECRET_ARN` | ARNs of the two secrets |
| `WOS_GRAPH_MODE`, `WOS_GRAPH_SECRET_ARN` or `WOS_NEPTUNE_ENDPOINT` | Graph connection |
| `WOS_INBOX_TABLE`, `WOS_ASSETS_BUCKET`, `WOS_ZONES_TABLE` | Storage |

## Outputs

- `AnthropicSecretArn`
- `OwnerTokenSecretArn`

## Permissions

The responder can read and write the inbox table, read the zones table and the assets bucket, read its two secrets and the graph and Confluent secrets, and send to `wos-events-dlt`. In Neptune mode it can connect to the cluster and read.
