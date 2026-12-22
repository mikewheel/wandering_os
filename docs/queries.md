# Graph queries

Example Cypher for the trip graph. Run them in the Aura console, or ask an AI client connected with the owner token to run them with the MCP tool `query_graph`. [DATA_MODEL.md](DATA_MODEL.md) describes the labels and edges.

- Parameters start with `$`.
- Sort by `t` (capture time in epoch milliseconds), then `seq` (order of receipt). `createdAt` holds the same time as ISO text, for display.
- Sort in a `WITH` before returning. An alias such as `RETURN g.eventId AS g` hides the node, and a later `ORDER BY g.t` fails.

## Trips

List every trip:

```cypher
MATCH (t:Trip)
OPTIONAL MATCH (t)-[:INCLUDES]->(e:Event)
WITH t, count(e) AS events ORDER BY t.startedAt
RETURN t.tripId AS tripId, t.name AS name, t.status AS status,
       t.startedAt AS startedAt, t.endedAt AS endedAt, events
```

A day's events in order, with their own coordinates or those of the nearest fix:

```cypher
MATCH (t:Trip {tripId:$tripId})-[:COVERS]->(d:Day {date:$date})<-[:ON]-(e:Event)
OPTIONAL MATCH (e)-[:AT]->(g:Geo)
WITH e, g ORDER BY e.t, e.seq
RETURN e.type AS type, e.createdAt AS createdAt, e.text AS text,
       coalesce(e.lat, g.lat) AS lat, coalesce(e.lon, g.lon) AS lon
```

## Route

The fixes of a trip in order:

```cypher
MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(g:Geo)
WHERE NOT g:Stay
WITH g ORDER BY g.t, g.seq
RETURN g.lat AS lat, g.lon AS lon, g.createdAt AS createdAt
```

Distance covered at each fix, for the first 500:

```cypher
MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(first:Geo)
WHERE NOT first:Stay AND NOT (:Geo)-[:TRACK]->(first)
MATCH p = (first)-[:TRACK*0..500]->(g:Geo)
WITH g, reduce(m = 0.0, r IN relationships(p) | m + r.meters) AS metersSoFar
ORDER BY metersSoFar
RETURN g.createdAt AS createdAt, g.lat AS lat, g.lon AS lon, metersSoFar
```

Stays, longest first:

```cypher
MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(s:Stay)
RETURN s.lat AS lat, s.lon AS lon, s.durationMin AS durationMin
ORDER BY s.durationMin DESC
```

What was captured during each stay. A stay runs from `t` to `endT`. One stored without `endT` ends at `t` plus `durationMin`, which is rounded to the minute:

```cypher
MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(s:Stay)
MATCH (t)-[:INCLUDES]->(e:Event)
WHERE NOT e:Stay AND e.t >= s.t
  AND e.t <= coalesce(s.endT, s.t + coalesce(s.durationMin, 0) * 60000)
WITH s, e ORDER BY e.t, e.seq
RETURN s.createdAt AS stayStart, collect(e.type) AS types
```

## Places

Where an event without coordinates was captured:

```cypher
MATCH (e:Event {eventId:$id})-[:AT]->(g:Geo)
RETURN g.lat AS lat, g.lon AS lon, g.createdAt AS createdAt
```

Geotagged photos near a point, from any trip:

```cypher
MATCH (p:Photo:Geo)
WHERE abs(p.lat - $lat) < 0.005 AND abs(p.lon - $lon) < 0.005
WITH p ORDER BY p.t
RETURN p.text AS caption, p.createdAt AS createdAt
```

## Bot conversations

Questions with their replies:

```cypher
MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(q:Event)<-[:REPLIES_TO]-(r:Reply)
WITH q, r ORDER BY q.t
RETURN q.text AS question, r.text AS reply, q.createdAt AS askedAt
```
