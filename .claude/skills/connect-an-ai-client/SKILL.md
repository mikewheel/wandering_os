---
name: connect-an-ai-client
description: Connect an AI client (Claude Code, Claude Desktop, or any MCP client) to the Wandering OS MCP server to ask about trips — anonymous, friend-token, or owner tier.
---
# Connect an AI client

The MCP (Model Context Protocol) server at `https://travel.michaelwheeler.ai/mcp` answers questions about trips from the graph. It is read-only
streamable HTTP with 8 tools, 2 resources (`graph://schema`, `graph://stats`) and 8 prompts. Anyone can connect, and every answer has privacy
zones and device details removed.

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
- Friend tokens see the same data as anonymous callers. An owner token also gets download links for video and audio attachments, which can contain GPS data, and sees a trip held until it ends (started with "Publish while live" off). Other callers get answers as if such a trip did not exist, except from a `query_graph` query that computes values: `toString(g.lat)` returns its exact positions (services/mcp/README.md lists what passes). A hidden trip is withheld the same way from every tier.
- An invalid token gets 401, even though anonymous access works.
- The limit is 300 requests per 5 minutes per IP address. Attachment links expire after 15 minutes.
- Read `graph://schema` before using `query_graph`. The server rejects writes, and adds `LIMIT 200` to queries that have no limit.
