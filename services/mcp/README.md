# MCP server

A read-only [MCP](https://modelcontextprotocol.io) server that lets an AI client answer questions about Mike's trips: where he is, what he saw, where he stopped. It runs as one Lambda function behind the same CloudFront distribution as the trip pages. The entry point is `handler` in [src/handler.ts](src/handler.ts).

![How AI clients reach the trip graph through the MCP server](../../docs/diagrams/ai-mcp.svg)

## Connect

```sh
claude mcp add --transport http wandering-os https://travel.michaelwheeler.ai/mcp
```

Claude Desktop custom connectors and other streamable-HTTP clients use the same URL. No account or token is needed. With a token, add a header:

```sh
claude mcp add --transport http wandering-os https://travel.michaelwheeler.ai/mcp \
  --header "Authorization: Bearer <your-token>"
```

For clients that cannot send headers, use `https://travel.michaelwheeler.ai/mcp?token=<your-token>`.

### Access tiers

| Tier | How to get it | Access |
|---|---|---|
| `public` | Connect without a token | Seven tools, both resources and the prompts; links to images |
| `friend` | A friend token | Same as `public` |
| `owner` | An owner token | Adds `query_graph`, links to video and audio files, which can contain GPS and device details, trips held until they end, and every event outside the trips |

An invalid or expired token gets `401`, even though anonymous access is open. Tokens are managed with `just mint-token --role friend --label alice --ttl 30d`, `just list-tokens` and `just revoke-token --label alice`.

## Prompts

Clients show these as slash commands. They are defined in [src/prompts.ts](src/prompts.ts).

| Prompt | What it does |
|---|---|
| `where-is-mike-now` | Latest position, and how old it is |
| `latest-capture` | The most recent thing Mike captured, with the image if there is one |
| `sixty-second-recap` | The whole trip in one paragraph |
| `best-photo-of-day` | Picks a day's best photo and defends the choice |
| `nature-documentary` | Narrates a day as a wildlife documentary |
| `noir-detective` | Reconstructs an afternoon from the evidence |
| `longest-dwell` | Where he stayed longest, and what he captured there |
| `quiz-me` | Shows a caption and asks for the neighborhood, three rounds |

Plain questions work too: "Where was Mike on Tuesday afternoon, and what did he see?"

## Tools

Defined in [src/server.ts](src/server.ts). Each returns JSON.

| Tool | Arguments | Returns | Example question |
|---|---|---|---|
| `list_trips` | | Name, dates, event count and distance of each trip, and whether it is live | "Is a trip happening now?" |
| `get_trip` | `tripId` | Distance, event counts by label, totals per day | "How many photos are in this trip?" |
| `get_route` | `tripId`, `maxPoints` (2–10,000, default 500) | The track as a GeoJSON `LineString`, evenly thinned to `maxPoints` with its first and last point | "Draw the route." |
| `get_timeline` | `tripId`, `types?`, `cursor?`, `limit` (1–200, default 50) | Events in capture order, in pages. Following `nextCursor` gives each event once | "What did he capture on the morning of the 4th?" |
| `get_stays` | `tripId` | Detected stops, longest first | "Where did he stop the longest?" |
| `get_event` | `eventId` | One event, including a voice note's transcript, with a 15-minute link to its file | "Show me that photo." |
| `where_at` | `iso_time` | Nearest visible position, and the five nearest events | "Where was he at 6 pm on Friday?" |
| `query_graph` | `cypher`, `params?` | Rows from a read-only Cypher query, for the owner token only | "Which day had the most photos?" |

`query_graph` answers the owner token only, because a query can compute values, such as `toString(g.lat)`, that the privacy scrub does not recognize. Other tiers see seven tools, and a call to `query_graph` gets the SDK's unknown-tool error.

Two resources describe the graph:

- `graph://schema` gives the labels, edges and ordering, with worked examples. The owner's copy ends with notes for `query_graph`.
- `graph://stats` returns node and edge counts by label and type. For `public` and `friend` the counts leave out the trips withheld from them, and the events outside every trip that the homepage does not show.

More example queries are in [docs/queries.md](../../docs/queries.md).

## Ground rules

- Everything is read-only.
- Locations inside privacy zones are hidden from every tier. A note written there keeps its text and loses its coordinates, and routes have gaps.
- File links expire after 15 minutes. Ask again for a new one.
- Each IP address may make 300 requests per five minutes.

## How a request is handled

1. CloudFront forwards `/mcp` to the Lambda's Function URL with an `x-origin-verify` header. Requests without the right value get `403`, so nobody can go around the rate limit.
2. `handler` accepts `POST` only and answers other methods with `405`.
3. It resolves the caller's tier from the token.
4. It builds a new MCP server and transport for the request with `createWosMcpServer`. There are no sessions or event streams; the response is one JSON body.
5. The tool queries the graph without the [deleted events](#deleted-events), and the result goes through the hidden-trip filter and the privacy scrub.

| Reads | For | Cached |
|---|---|---|
| Graph database | All tools | No |
| Graph database | The deleted events it still holds | Until the next ledger scan |
| Zones table | Privacy scrub | 60 seconds |
| Ledger table | Deleted events; deleted and hidden trips; trips held until they end; the trips `public` and `friend` may see | 60 seconds |
| SSM `/wos/tokens` | Tiers | 5 minutes |
| Assets bucket | Presigned links | No |

The call fails and returns no data when the zones, the ledger, or what the graph still holds of deleted events and withheld trips cannot be read.

The app uploads positions inside a zone with a decoy only once the server has had the zone for two minutes (`settleSeconds` in
[ZoneSync.swift](../../app/BasicEventProducer/Features/PrivacyZones/ZoneSync.swift)). The zone cache's 60 seconds plus the Lambda's 29-second
timeout must stay below that wait, so lengthen the cache only together with it.

### Privacy scrub

[src/scrub.ts](src/scrub.ts) applies to every tier, the owner included. Zone rules come from [shared](../shared/README.md#privacy-zones).

| Data | Treatment |
|---|---|
| Coordinates in a drop zone | Set to null, with the altitude and accuracy; the rest of the event stays |
| Coordinates in a mask zone | Moved to the zone's decoy point; the altitude and accuracy are set to null |
| Stays and `query_graph` rows within 250 m of a zone | Treated as inside the zone |
| Routes | Drop-zone points removed; a run of masked points becomes one |
| Device metadata (`idfv`, `battery*`, `thermal*`, `lowPowerMode`, `systemVersion`, `model`) | Removed at any depth |
| Any row that still contains a number pair inside a zone | Dropped. This catches renamed columns in `query_graph` |

`where_at` fetches extra candidates and returns the nearest fix that still has coordinates.

### Deleted, hidden and held trips

[src/hiddenTrips.ts](src/hiddenTrips.ts) picks these trips from the ledger's `STATE` rows, which [src/ledgerScan.ts](src/ledgerScan.ts) reads and caches together with the deletes of single events, from one scan by [shared](../shared/README.md#reading-every-trip). Every tool drops rows that carry the trip's id, alone or inside a Day key (`<tripId>#<date>`); the tools that take a trip or event id answer as for an unknown one, and `where_at` leaves the trip out of its search. `query_graph` also drops rows that carry a stored value of the trip, its events or its days, a `live` status included. It reads these values before and after the caller's query, which covers a deleted trip that the graph-writer removes in between and an event that has just reached a hidden trip. For `public` and `friend`, `graph://stats` leaves out the trip's nodes and every edge that touches one.

| Trip | Ledger state | `public`, `friend` | `owner` |
|---|---|---|---|
| Deleted | `deletedAt`, the tombstone a `trip_delete` writes, whatever else the row holds | Withheld | Withheld |
| Hidden | `visibility: hidden`, set by a takedown through the API | Withheld | Withheld |
| Held | Started with `publishWhileLive: false`, and neither ended nor released through `POST /v1/trips/{tripId}/publish` | Withheld | Visible |
| Not started | No `startedAt`: the trip's events reached the graph before its `trip_start`, which can hold the trip | Withheld | Visible |
| Unknown | No `STATE` row in the cached scan, such as a trip whose row the scan has not picked up yet | Withheld | Visible |

`public` and `friend` see only the trips whose `STATE` row the scan shows as visible, a list that `hiddenTripsFor` passes to their server as `visible()`. A server built for any tier but `owner`, or for no tier, from a trip source without that list withholds every trip, and each call that reads the trips logs the warning `no visible-trip list; every trip withheld`. The scan is cached for 60 seconds, so a new trip can take that long to reach them. A deleted trip is withheld from every tier within 60 seconds of its delete, and the graph-writer then removes it from the graph.

### Events outside every trip

Of the events captured outside a trip, `public` and `friend` get those the homepage shows as stray captures, and no more of each than it shows there, except that `get_event` links a photo at the size it was uploaded, as it does in trips. The homepage shows a copy that fits in 1,600 × 1,600 pixels. The owner gets every event whole. [shared/src/strays.ts](../shared/src/strays.ts) defines a stray for this server and the publisher: an event outside every trip whose type is published, smoke-test events excepted.

| Tool | `public`, `friend` |
|---|---|
| `get_event` | A stray's type, time, place and the first 200 characters of its text, with a link when its file is an image. Any other event outside the trips, such as a location point, answers as an unknown id |
| `where_at` | Ranks the strays among the events of the visible trips, each with its type, time, place and the same excerpt. The nearest position comes from a visible trip |
| `graph://stats` | Of the events outside the trips, counts the strays, under `Event` and the label of their type. With `Geo` among them, the count would tell how many places a privacy zone hides |

### Deleted events

An event is gone from every tool, on every tier, within about 60 seconds of the API's 202 for its `event_delete`, whether or not the graph has applied the delete. The API writes the delete to the ledger before it answers, and the cached ledger scan returns it. The graph-writer removes the event from the graph seconds later, or at the next `just replay` when the graph was unreachable.

For each scan, [src/deletedEvents.ts](src/deletedEvents.ts) looks up in the graph what the graph-writer will remove:

- the event, unless its type cannot be deleted
- the bot replies to it
- the stays around its capture time, when it was captured with coordinates. Until the graph-writer stores that time in the ledger (`fixT`), it comes from the event's node:
  - After an edit of its place, the node no longer shows whether the event came with coordinates, so the event counts as if it had. The stays around one that came without return when the graph-writer applies the delete.
  - After an edit of its time, the node has the new time. The stays around the old one go when the graph-writer applies the delete. While the graph has applied the first of two such edits and not the second, the stays around that first new time are left out.

The lookup is one query while the ledger holds a delete, and a second one for the stays once a deleted event had coordinates. Every call until the next scan uses the result:

| Tool | Effect |
|---|---|
| `get_timeline`, `get_route`, `get_stays`, `where_at` | The query leaves these nodes out, so a timeline page is full and `where_at` ranks what remains |
| `get_event` | Answers as for an unknown id, without a link to the file. A link handed out before the delete works until it expires |
| `list_trips`, `get_trip` | Counts, days, distance and summary come from the events that remain. A trip with a deleted fix or summary takes one more query for each |
| `query_graph` | Drops rows that carry the id or a stored value of one of these nodes. Rows of another event with the same time, coordinate or text drop too. Values that events have in common, such as `streamSessionId` and `activityType`, are not compared |
| `graph://stats` | Counts these nodes until the graph-writer removes them |

An event that borrowed its place from a deleted fix has no coordinates until the graph-writer gives it the next fix.

### Values `query_graph` lets through

`query_graph` compares stored values, so these reach the owner token from a hidden trip, and from a deleted trip or event until the graph-writer has removed it:

- Values a query computes from stored ones, at whatever precision or form it keeps: `toString(g.lat)` gives a position exactly and `round(g.lat, 4)` to about 10 m, `g.t + 1` gives a time, and `toUpper(t.name)` and `split(e.text, ' ')` give the trip's name and a note's words.
- Stored numbers other than `t`, `endT`, `lat` and `lon`, such as `alt`, `hAcc` and `durationMin`; low-entropy values such as `tz` and `type`; and edge properties such as `TRACK.meters` and `dtSec`.
- The `date` and `key` of a day whose only events were deleted. The days of a hidden or deleted trip are compared.
- Aggregates such as `count()`, and the owner's `graph://stats`, which counts every trip.

A query that computes values, on purpose or because the client rounds coordinates for display, reads a withheld trip's track, times, name and text. That is why the other tiers get no `query_graph`.

Smoke-test events, labelled `:Synthetic`, are left out of `get_timeline` and `where_at`, and `query_graph` drops rows that carry their values, as it does for hidden trips.

### Read-only enforcement

| Layer | Mechanism |
|---|---|
| Query check | [src/cypher-guard.ts](src/cypher-guard.ts) rejects `CREATE`, `MERGE`, `DELETE`, `SET`, `CALL` and similar words, adds `LIMIT 200` when missing, and each query times out after 10 seconds |
| Database | AuraDB queries run in a read transaction. In Neptune mode the function's IAM role allows reads only |

The query check looks at whole words anywhere in the text, so a string literal such as `'set'` is rejected too. Pass such values through `params`.

## Configuration

Set in [infra/lib/mcp-stack.ts](../../infra/lib/mcp-stack.ts). The rate limit and CloudFront route are in [infra/lib/web-stack.ts](../../infra/lib/web-stack.ts).

| Variable | Meaning |
|---|---|
| `WOS_GRAPH_MODE` | `aura` (default) or `neptune` |
| `WOS_GRAPH_SECRET_ARN` | Secret with the AuraDB address and credentials |
| `WOS_NEPTUNE_ENDPOINT` | Cluster endpoint, in `neptune` mode |
| `WOS_ZONES_TABLE` | Privacy zones table |
| `WOS_LEDGER_TABLE` | Ledger table: deleted events; deleted, hidden and held trips; the trips `public` and `friend` may see |
| `WOS_ASSETS_BUCKET` | Bucket that file links point to |
| `WOS_TOKENS_PARAM` | SSM parameter with token hashes |
| `WOS_MCP_PUBLIC` | `true` allows anonymous callers. Set by the CDK context value `mcpPublic`, default true |
| `WOS_ORIGIN_VERIFY_SECRET_ARN` | Secret shared with CloudFront |
| `WOS_RATE_LIMIT_PER_HOUR` | Optional limit per caller inside the Lambda; the stack leaves it unset |
| `WOS_TOKENS` | JSON token list for local runs, in place of SSM |

## Tests

```bash
npm test --workspace services/mcp
```

The suites named `*.int.test.ts` use containers. `ledgerScan` needs Docker for DynamoDB Local, and the others need Docker or `WOS_GRAPH_URI` for Neo4j 5.

| Suite | Checks |
|---|---|
| [tools.int](test/tools.int.test.ts) | The answers of every tool. A timeline read in pages of any size holds each event once. No tool returns a bot reply once its question is deleted, including a reply the graph-writer stored before its question |
| [journey-july4.int](test/journey-july4.int.test.ts) | Events sent through the real API and graph-writer code, then queried with an MCP client |
| [server-deleted-events.int](test/server-deleted-events.int.test.ts) | With a delete in the ledger only, every tool on every tier answers as it does once the graph-writer has applied the delete |
| [server-deleted-events](test/server-deleted-events.test.ts) | A call fails when the deleted events cannot be looked up, and costs no extra query when there are none. `query_graph` drops the rows of a deleted event that leaves the graph during the call |
| [server-hidden](test/server-hidden.test.ts) | The answers of every tool about a hidden trip. `query_graph` drops the rows of a deleted trip that leaves the graph during the call, and of an event that reaches a hidden trip just before the query |
| [server-deleted](test/server-deleted.test.ts), [server-held](test/server-held.test.ts) | The answers of every tool at each tier about a deleted trip, a held trip, and a trip the ledger scan does not know |
| [server-fail-closed](test/server-fail-closed.test.ts) | A server for `public`, `friend` or no tier built without the list of visible trips withholds every trip and logs a warning |
| [server-roles](test/server-roles.test.ts) | Which tools each tier can call |
| [server-strays](test/server-strays.test.ts) | What each tier gets from `get_event` about an event outside every trip. `tools.int` compares `where_at` and `get_event` with the homepage file the publisher writes |
| [server-stats](test/server-stats.test.ts) | `graph://stats` at each tier |
| [decimate](test/decimate.test.ts) | A thinned route keeps its first and last point |
| [ledgerScan.int](test/ledgerScan.int.test.ts) | The ledger scan finds hidden, held and deleted trips, and deleted events |

[src/scrub.ts](src/scrub.ts) must keep 100% branch coverage.
