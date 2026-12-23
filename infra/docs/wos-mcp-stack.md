# WosMcpStack

The MCP server that AI clients use to ask about trips. One stateless Lambda answers read-only queries from the graph. Source: [lib/mcp-stack.ts](../lib/mcp-stack.ts).

![Request path from an AI client through CloudFront to the MCP Lambda](../../docs/diagrams/stack-mcp.svg)

Clients connect to `https://travel.michaelwheeler.ai/mcp`, the `McpPublicUrl` output of [WosWebStack](wos-web-stack.md). The `McpUrl` output here is the raw Function URL, and it answers 403 to anything that does not come through CloudFront.

## Resources

| Logical name | Service | Details |
| --- | --- | --- |
| `McpFn` | Lambda | [services/mcp](../../services/mcp/README.md), 512 MB, 29 s. Joins the graph VPC in Neptune mode. |
| Function URL | Lambda | `authType: NONE`, because MCP clients cannot sign requests with AWS credentials |
| `OriginVerify` | Secrets Manager | Generated 48-character secret shared with CloudFront |

## Access control

A request passes these checks in order:

1. **WAF rate rule**, in [WosWebStack](wos-web-stack.md#waf): blocks an IP above 300 requests in 5 minutes.
2. **Origin check**: CloudFront adds an `x-origin-verify` header holding the `OriginVerify` secret. The handler returns 403 without it.
3. **Method**: `POST` only; anything else gets 405.
4. **Bearer token**: `Authorization: Bearer <token>`, or `?token=` for clients that cannot set headers. The handler compares its hash with `/wos/tokens` and gets a role, `owner` or `friend`. An invalid token gets 401.
5. **No token**: served with the `public` role when `mcpPublic` is true, otherwise 401.

## Configuration

| Context key | Default | Effect |
| --- | --- | --- |
| `mcpPublic` | `true` | Serves requests that carry no token, with the seven tools a friend token gets |
| `mcpReservedConcurrency` | unset | Caps concurrent executions. New AWS accounts cannot reserve concurrency until their Lambda quota is raised. |
| `graphMode` | `aura` | Selects the graph credentials and the VPC |

| Variable | Purpose |
| --- | --- |
| `WOS_GRAPH_MODE` | `aura` or `neptune` |
| `WOS_GRAPH_SECRET_ARN` or `WOS_NEPTUNE_ENDPOINT` | Graph connection |
| `WOS_ZONES_TABLE` | Privacy zones applied to every result |
| `WOS_LEDGER_TABLE` | Trip `STATE` rows: deleted, hidden and held trips, and the trips `public` and `friend` callers may see. `REV#` rows: deleted events |
| `WOS_ASSETS_BUCKET` | Source of presigned media URLs |
| `WOS_TOKENS_PARAM`, `WOS_MCP_PUBLIC`, `WOS_ORIGIN_VERIFY_SECRET_ARN` | Access control |
| `WOS_RATE_LIMIT_PER_HOUR` | Optional hourly limit per token or IP, set from the `rateLimitPerHour` prop. `makeApp()` leaves it unset. |

## Permissions

Read-only: the zones and ledger tables, the assets bucket, `/wos/tokens`, and the `OriginVerify` and graph secrets. In Neptune mode the role can connect and read, with no write action.
