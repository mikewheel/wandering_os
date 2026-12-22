# Stack reference

One page per CloudFormation stack: what it creates, its configuration, its outputs and its permissions. [infra/README.md](../README.md) covers how the stacks fit together, the context keys and deploys.

| Page | Read it for |
| --- | --- |
| [wos-dns-stack.md](wos-dns-stack.md) | Domain delegation and the certificate |
| [wos-core-stack.md](wos-core-stack.md) | Buckets, tables, retention, cost alerts |
| [wos-bus-stack.md](wos-bus-stack.md) | Kafka credentials, the `KafkaConsumer` construct, dead letters, the archiver |
| [wos-graph-stack.md](wos-graph-stack.md) | The graph-writer; AuraDB and Neptune modes |
| [wos-mcp-stack.md](wos-mcp-stack.md) | The MCP endpoint and how it is protected |
| [wos-web-stack.md](wos-web-stack.md) | CloudFront paths and caching, WAF, the publishers |
| [wos-api-stack.md](wos-api-stack.md) | HTTP routes and their Lambdas |
| [wos-bot-stack.md](wos-bot-stack.md) | The `@bot` responder |
| [wos-flink-stack.md](wos-flink-stack.md) | The Managed Flink application |
| [wos-ci-stack.md](wos-ci-stack.md) | The GitHub Actions deploy role |
| [wos-observability-stack.md](wos-observability-stack.md) | The dashboard and the saved trace query; adding or removing a function or alarm they show |

The diagrams on these pages come from [docs/diagrams](../../docs/diagrams/README.md), which also links their editable Lucid versions.
