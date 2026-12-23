---
name: connect-an-ai-client
description: Connect an AI client (Claude Code, Claude Desktop, or any MCP client) to the Wandering OS MCP server to ask about trips — anonymous, friend-token, or owner tier.
---
# Connect an AI client

The MCP (Model Context Protocol) server at `https://travel.michaelwheeler.ai/mcp` answers questions about trips from the graph. It is read-only
streamable HTTP with 7 tools for every caller plus `query_graph` for the owner token, 2 resources (`graph://schema`, `graph://stats`) and
8 prompts. Anyone can connect, and every answer has privacy zones and device details removed.

## Read first
- services/mcp/README.md: the tools, access tiers and limits.

## Commands
```bash
# anonymous
claude mcp add --transport http wandering-os https://travel.michaelwheeler.ai/mcp

# friend or owner token
claude mcp add --transport http wandering-os https://travel.michaelwheeler.ai/mcp \
  --header "Authorization: Bearer <token>"
```
If the client can't send headers, append `?token=<token>` to the URL. Create a token with `just mint-token --role friend --label alice --ttl 30d`.

## Gotchas
- If the custom domain is not set up in your account, use the CloudFront domain plus `/mcp` (docs/GETTING_STARTED.md lists it). The Lambda Function URL answers 403 to every caller except CloudFront.
- Friend tokens see the same data as anonymous callers. An owner token also gets `query_graph`, download links for video and audio attachments, which can contain GPS data, and a trip held until it ends (started with "Publish while live" off). Other callers get answers as if such a trip did not exist, `graph://stats` included, and the same for a trip the ledger has no row for yet. Of the events outside every trip they get the stray captures the homepage shows, and the owner gets all. A hidden trip and a deleted event are withheld from every tier, within about a minute of the change.
- An invalid token gets 401, even though anonymous access works.
- The limit is 300 requests per 5 minutes per IP address. Attachment links expire after 15 minutes.
- With the owner token, read `graph://schema` before using `query_graph`. The server rejects writes, and adds `LIMIT 200` to queries that have no limit. Without the owner token, `tools/list` shows seven tools and a call to `query_graph` gets an unknown-tool error.
