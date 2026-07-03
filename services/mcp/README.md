# Wandering OS MCP server

Ask an AI about Mike's trips: where he is, what he saw, where he lingered.
This is a read-only [MCP](https://modelcontextprotocol.io) server over his
travel graph — you bring your own AI client, it brings the evidence.

## Connect (Claude Code)

```sh
claude mcp add --transport http wandering-os <function-url> \
  --header "Authorization: Bearer <your-token>"
```

Mike gives you the `<function-url>` and your personal `<your-token>`.

**Client can't send headers?** Append the token to the URL instead:

```
<function-url>?token=<your-token>
```

Works the same in any streamable-HTTP MCP client (Claude Desktop custom
connectors, etc.) — it is a standard stateless MCP endpoint.

## Slash-command prompts (start here)

Zero blank page: these ship as MCP prompt templates, so they show up as
slash-commands in your client.

| Prompt | What it does |
|---|---|
| `where-is-mike-now` | Live position from the current trip head — staleness and all |
| `latest-capture` | The latest thing Mike saw, shown if possible |
| `sixty-second-recap` | The whole trip in one tight paragraph |
| `best-photo-of-day` | Picks the day's best photo and defends the choice |
| `nature-documentary` | Narrates a day like a documentary. Mike is the wildlife |
| `noir-detective` | Reconstructs an afternoon strictly from the evidence |
| `longest-dwell` | Where he lingered longest, and what he captured there |
| `quiz-me` | Caption → guess the neighborhood. Three rounds, scored |

Or just ask in plain words: *"Where was Mike Tuesday afternoon and what did
he see?"*

## Tools & resources (for the curious)

Tools: `list_trips`, `get_trip`, `get_route` (GeoJSON), `get_timeline`,
`get_stays`, `get_event` (15-minute attachment links), `where_at`, and
`query_graph` — a read-only Cypher escape hatch. Resources: `graph://schema`
(read this before writing Cypher) and `graph://stats`.

## Ground rules

- Read-only, twice over: writes are rejected by the app **and** by the
  database's read transaction.
- Privacy zones are invisible: anything captured inside them does not exist
  from where you stand — gaps in routes are deliberate.
- Attachment links expire after 15 minutes; ask again for fresh ones.
- Tokens are personal; per-token rate limiting may be enabled if things get
  spicy.
