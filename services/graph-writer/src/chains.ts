import { haversineMeters, type RunFn } from '@wos/shared'

/**
 * Linking an event into its trip's chains (§6.2) by time: `NEXT` over every
 * event, `TRACK` over the events with coordinates, `FIRST`, and the day. The
 * writer links an event that arrives late this way, and a moved event is
 * linked again the same way (revise.ts).
 */

/** An event as the chains see it: ordered by `(t, seq)`, and on `TRACK` when it has coordinates. */
export interface ChainNode {
  eventId: string
  t: number
  seq: string
  geo: { lat: number; lon: number } | null
}

export interface Neighbor {
  eventId: string
  t: number
  seq: string
  lat?: number
  lon?: number
}

/** The events on either side of a node, among all of the trip's events and among its located ones. */
export interface Neighbors {
  pred?: Neighbor
  succ?: Neighbor
  geoPred?: Neighbor
  geoSucc?: Neighbor
}

/** The node's neighbours at its `(t, seq)`; the node itself does not count. */
export async function findNeighbors(
  run: RunFn,
  tripId: string,
  node: ChainNode,
): Promise<Neighbors> {
  const [pred, succ] = await Promise.all([
    neighborQuery(run, tripId, node, 'pred'),
    neighborQuery(run, tripId, node, 'succ'),
  ])
  if (!node.geo) return { pred, succ }
  const [geoPred, geoSucc] = await Promise.all([
    neighborQuery(run, tripId, node, 'pred', true),
    neighborQuery(run, tripId, node, 'succ', true),
  ])
  return { pred, succ, geoPred, geoSucc }
}

/** Splice the node between its neighbours in `NEXT`, and in `TRACK` when it has coordinates. */
export async function spliceNode(run: RunFn, node: ChainNode, neighbors: Neighbors): Promise<void> {
  await spliceChain(run, 'NEXT', node, neighbors.pred, neighbors.succ)
  if (node.geo) await spliceChain(run, 'TRACK', node, neighbors.geoPred, neighbors.geoSucc)
}

/** Point the trip's `FIRST` at the node. */
export async function takeFirst(run: RunFn, tripId: string, eventId: string): Promise<void> {
  await run(`MATCH (t:Trip {tripId:$tripId})-[f:FIRST]->(:Event) DELETE f`, { tripId })
  await run(
    `MATCH (t:Trip {tripId:$tripId}), (e:Event {eventId:$eventId})
     MERGE (t)-[:FIRST]->(e)`,
    { tripId, eventId },
  )
}

/** File the event under its local day; a new day is spliced into the trip's day chain. */
export async function wireDay(
  run: RunFn,
  tripId: string,
  eventId: string,
  day: string,
  tz: number | null,
): Promise<void> {
  const dayKey = `${tripId}#${day}`
  const existing = await run(`MATCH (d:Day {key:$dayKey}) RETURN d.key AS key LIMIT 1`, { dayKey })
  await run(
    `MERGE (d:Day {key:$dayKey})
     ON CREATE SET d.date = $day, d.tz = $tz
     WITH d
     MATCH (t:Trip {tripId:$tripId})
     MERGE (t)-[:COVERS]->(d)
     WITH d
     MATCH (e:Event {eventId:$eventId})
     MERGE (e)-[:ON]->(d)`,
    { dayKey, day, tz, tripId, eventId },
  )
  if (existing.length > 0) return

  // New Day: splice it into the per-trip Day NEXT chain (same shape as events).
  const [pred] = await run(
    `MATCH (t:Trip {tripId:$tripId})-[:COVERS]->(d:Day)
     WHERE d.date < $day RETURN d.key AS key ORDER BY d.date DESC LIMIT 1`,
    { tripId, day },
  )
  const [succ] = await run(
    `MATCH (t:Trip {tripId:$tripId})-[:COVERS]->(d:Day)
     WHERE d.date > $day RETURN d.key AS key ORDER BY d.date ASC LIMIT 1`,
    { tripId, day },
  )
  if (pred && succ) {
    await run(
      `MATCH (p:Day {key:$predKey})-[r:NEXT]->(s:Day {key:$succKey}) DELETE r`,
      { predKey: pred.key, succKey: succ.key },
    )
  }
  if (pred) {
    await run(`MATCH (p:Day {key:$predKey}), (n:Day {key:$dayKey}) MERGE (p)-[:NEXT]->(n)`, {
      predKey: pred.key,
      dayKey,
    })
  }
  if (succ) {
    await run(`MATCH (n:Day {key:$dayKey}), (s:Day {key:$succKey}) MERGE (n)-[:NEXT]->(s)`, {
      dayKey,
      succKey: succ.key,
    })
  }
}

async function neighborQuery(
  run: RunFn,
  tripId: string,
  node: ChainNode,
  direction: 'pred' | 'succ',
  geoOnly = false,
): Promise<Neighbor | undefined> {
  const cmp = direction === 'pred' ? '<' : '>'
  const order = direction === 'pred' ? 'DESC' : 'ASC'
  const geoFilter = geoOnly ? 'AND a:Geo' : ''
  const rows = await run(
    `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(a:Event)
     WHERE NOT a:Stay ${geoFilter} AND a.eventId <> $eventId
       AND ((a.t ${cmp} $t) OR (a.t = $t AND a.seq ${cmp} $seq))
     RETURN a.eventId AS eventId, a.t AS t, a.seq AS seq, a.lat AS lat, a.lon AS lon
     ORDER BY a.t ${order}, a.seq ${order} LIMIT 1`,
    { tripId, eventId: node.eventId, t: node.t, seq: node.seq },
  )
  return rows[0] as Neighbor | undefined
}

/**
 * The splice (§6.2): delete the edges out of pred and into succ, then wire
 * pred→node→succ with recomputed weights, and distances on `TRACK`. In an
 * intact chain the edge deleted is the one between pred and succ. A replay
 * into a kept graph sends the two ends of a gap before the events in it, and
 * the fast path links those ends to each other from the reset pointers; the
 * event later spliced in next to either end removes that edge.
 */
async function spliceChain(
  run: RunFn,
  edge: 'NEXT' | 'TRACK',
  node: ChainNode,
  pred: Neighbor | undefined,
  succ: Neighbor | undefined,
): Promise<void> {
  const withMeters = edge === 'TRACK'
  const meters = (a: { lat?: number; lon?: number }, b: { lat?: number; lon?: number }) =>
    withMeters ? { meters: haversineMeters(a.lat!, a.lon!, b.lat!, b.lon!) } : {}
  const here = { lat: node.geo?.lat, lon: node.geo?.lon }
  if (pred) {
    await run(`MATCH (:Event {eventId:$predId})-[r:${edge}]->(:Event) DELETE r`, {
      predId: pred.eventId,
    })
  }
  if (succ) {
    await run(`MATCH (:Event)-[r:${edge}]->(:Event {eventId:$succId}) DELETE r`, {
      succId: succ.eventId,
    })
  }
  if (pred) {
    await run(
      `MATCH (p:Event {eventId:$predId}), (n:Event {eventId:$newId})
       MERGE (p)-[r:${edge}]->(n) SET r.dtSec = $dtSec${withMeters ? ', r.meters = $meters' : ''}`,
      {
        predId: pred.eventId,
        newId: node.eventId,
        dtSec: (node.t - pred.t) / 1000,
        ...meters(pred, here),
      },
    )
  }
  if (succ) {
    await run(
      `MATCH (n:Event {eventId:$newId}), (s:Event {eventId:$succId})
       MERGE (n)-[r:${edge}]->(s) SET r.dtSec = $dtSec${withMeters ? ', r.meters = $meters' : ''}`,
      {
        newId: node.eventId,
        succId: succ.eventId,
        dtSec: (succ.t - node.t) / 1000,
        ...meters(here, succ),
      },
    )
  }
}
