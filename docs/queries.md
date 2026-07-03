# Canonical graph queries (PRD §6.4)

Mirrored as MCP examples in `graph://schema`. Two spines: the **temporal spine**
(`(:Event)-[:NEXT {dtSec}]->(:Event)` bucketed under `:Day`) and the **spatial
track** (`(:Geo)-[:TRACK {dtSec, meters}]->(:Geo)`). Every event node carries
`t` (epoch ms — use for arithmetic) alongside `createdAt` (ISO — display) and
`seq` (receipt ULID — tie-breaks). Ordering idiom: `ORDER BY e.t, e.seq`.

> Dialect note: these queries stay inside the openCypher common subset so they
> run unchanged on AuraDB (default) and Neptune (`graphMode=neptune`). Careful
> with projection aliases: `RETURN g.eventId AS g … ORDER BY g.t` shadows the
> node variable — sort in a `WITH` before projecting.

```cypher
-- The track of a trip, in order (index-friendly)
MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(g:Geo)
RETURN g.lat AS lat, g.lon AS lon, g.createdAt AS createdAt
ORDER BY g.t, g.seq;

-- Walk the track with cumulative distance (chain form)
MATCH (t:Trip {tripId:$tripId})-[:FIRST]->(:Event)
MATCH p = (g0:Geo)-[:TRACK*..500]->(gn:Geo) WHERE (t)-[:INCLUDES]->(g0)
RETURN gn.lat AS lat, gn.lon AS lon,
       reduce(m = 0.0, r IN relationships(p) | m + r.meters) AS metersSoFar;

-- Where was I when I captured event X?
MATCH (e:Event {eventId:$id})-[:AT]->(g:Geo)
RETURN g.lat AS lat, g.lon AS lon, g.createdAt AS createdAt;

-- Geotagged photos from any era near a point (retro import payoff)
MATCH (p:Photo:Geo)
WHERE abs(p.lat - $lat) < 0.005 AND abs(p.lon - $lon) < 0.005
RETURN p.text AS caption, p.createdAt AS createdAt
ORDER BY p.t;

-- Dwells of a trip, longest first
MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(s:Stay)
RETURN s.lat AS lat, s.lon AS lon, s.durationMin AS durationMin
ORDER BY s.durationMin DESC;

-- A day's events in order, with coordinates where known
MATCH (t:Trip {tripId:$tripId})-[:COVERS]->(d:Day {date:$date})<-[:ON]-(e:Event)
OPTIONAL MATCH (e)-[:AT]->(g:Geo)
WITH e, g ORDER BY e.t, e.seq
RETURN e.type AS type, e.createdAt AS createdAt, e.text AS text,
       coalesce(e.lat, g.lat) AS lat, coalesce(e.lon, g.lon) AS lon;

-- The conversation: questions and their bot replies
MATCH (r:Reply)-[:REPLIES_TO]->(q:Event)
WHERE (:Trip {tripId:$tripId})-[:INCLUDES]->(q)
WITH q, r ORDER BY q.t
RETURN q.text AS question, r.text AS reply, q.createdAt AS askedAt;
```
