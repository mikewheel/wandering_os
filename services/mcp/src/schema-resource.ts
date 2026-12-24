/**
 * `graph://schema` (PRD §7.2): §6.1 + §3.3 rendered as LLM-consumable
 * markdown — labels, properties, edge directions, the `t`/`seq` ordering
 * idiom, and three worked queries mirrored from docs/queries.md.
 */
export const GRAPH_SCHEMA_MD = `# Wandering OS graph schema

One trip = one \`:Trip\` node fanning out to \`:Event\` nodes on two spines:
the **temporal spine** (\`NEXT\`) bucketed under \`:Day\`, and the **spatial
track** (\`TRACK\`) through the \`:Geo\` members.

## Node labels

| Label | Meaning |
|---|---|
| \`:Trip\` | \`{tripId, name, startedAt, endedAt, summary, tz, status}\` — \`status\` is \`live\` or \`archived\` |
| \`:Day\` | \`{key, date, tz}\` — one per trip-local calendar day, \`date\` is \`YYYY-MM-DD\` |
| \`:Event\` | every captured thing; always combined with a modality label |
| Modality | \`:Note\` \`:Location\` \`:Photo\` \`:Video\` \`:Audio\` \`:Workout\` \`:Sensor\` \`:Bluetooth\` \`:Llm\` \`:Reply\` \`:Marker\` (trip_start/pause/resume/end/summary) \`:Stay\` |
| \`:Geo\` | cross-cutting: the node carries its **own** \`lat\`/\`lon\` → member of the TRACK |
| \`:Imported\` | retro-imported or backdated provenance |
| \`:Derived\` | system-generated (dwell detection, chapters) |

Example: a live stream tick is \`:Event:Location:Geo\`; a geotagged 2019 photo
is \`:Event:Photo:Geo:Imported\`; a detected dwell is \`:Event:Stay:Geo:Derived\`.

## Event properties

\`{eventId, seq, type, createdAt, t, tzOffsetMin, text, s3Key, mime, lat, lon,
alt, hAcc, streamSessionId, durationMin, endT, activityType, transcript,
replyTo, gapStart, gapEnd}\` — sparse; only what the event carries.
\`tzOffsetMin\` is the UTC offset of the event's local time, in minutes. The
owner can give an event a new time and place after capture; the node holds the
new values.
A \`:Stay\` runs from \`t\` to \`endT\` (epoch ms); \`durationMin\` is rounded
to the minute. A stay without \`endT\` ends at \`t + durationMin * 60000\`.
On a \`:Workout\`, \`t\` is the start, \`durationMin\` the active minutes without
its pauses, and \`activityType\` the kind, such as \`hike\` or \`ride\`. Its distance
is in \`text\`.
\`transcript\` is the app's transcript of a voice note or video. A \`:Reply\`
stored since \`replyTo\` was added names its question's \`eventId\` there; an
older one may lack it. A \`:Reply\` that asks about a quiet stretch of the trip
holds the stretch's ends in \`gapStart\` and \`gapEnd\` (ISO strings).

**The ordering idiom (important):** every event stores \`t\` (epoch **ms** —
use it for all time arithmetic and comparisons) alongside \`createdAt\` (ISO
string — display only) and \`seq\` (receipt ULID — tie-breaker). Order events
with \`ORDER BY e.t, e.seq\`. Beware projection aliases: \`RETURN g.eventId AS
g … ORDER BY g.t\` shadows the node variable — sort in a \`WITH\` before
projecting.

## Edges (directions matter)

| Edge | Shape |
|---|---|
| \`(:Trip)-[:INCLUDES]->(:Event)\` | membership |
| \`(:Trip)-[:FIRST]->(:Event)\` | earliest event |
| \`(:Trip)-[:COVERS]->(:Day)\` and \`(:Event)-[:ON]->(:Day)\` | day bucketing (trip-local time) |
| \`(:Event)-[:NEXT {dtSec}]->(:Event)\` | temporal spine, consecutive events |
| \`(:Geo)-[:TRACK {dtSec, meters}]->(:Geo)\` | spatial track, consecutive fixes; \`meters\` is haversine |
| \`(:Event)-[:AT {dtSec}]->(:Geo)\` | a non-Geo event anchored to its nearest-in-time fix (≤ 15 min) |
| \`(:Reply)-[:REPLIES_TO]->(:Event)\` | bot answers, when the question was stored before the reply |
| \`(:Day)-[:NEXT]->(:Day)\` | day chain per trip |

## Worked queries

The track of a trip, in order (index-friendly):

\`\`\`cypher
MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(g:Geo)
WHERE NOT g:Stay
RETURN g.lat AS lat, g.lon AS lon, g.createdAt AS createdAt
ORDER BY g.t, g.seq
\`\`\`

A day's events in order, with coordinates where known (own or via AT):

\`\`\`cypher
MATCH (t:Trip {tripId:$tripId})-[:COVERS]->(d:Day {date:$date})<-[:ON]-(e:Event)
OPTIONAL MATCH (e)-[:AT]->(g:Geo)
WITH e, g ORDER BY e.t, e.seq
RETURN e.type AS type, e.createdAt AS createdAt, e.text AS text,
       coalesce(e.lat, g.lat) AS lat, coalesce(e.lon, g.lon) AS lon
\`\`\`

Dwells of a trip, longest first:

\`\`\`cypher
MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(s:Stay)
RETURN s.lat AS lat, s.lon AS lon, s.durationMin AS durationMin
ORDER BY s.durationMin DESC
\`\`\`
`

/** The end of `graph://schema` for the owner, the one tier with `query_graph`. */
export const QUERY_GRAPH_NOTES_MD = `
Notes for \`query_graph\`: read-only (writes are rejected twice), a
\`LIMIT 200\` is injected when you don't provide one, queries time out after
10 s, and results are privacy-scrubbed — rows inside the owner's privacy
zones simply do not exist from where you stand.
`
