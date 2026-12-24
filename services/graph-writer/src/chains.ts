import { haversineMeters, type RunFn } from '@wos/shared'

/**
 * Linking an event into its trip's chains (§6.2) by time: `NEXT` over every
 * event, `TRACK` over the events with coordinates, `FIRST`, and the day. An
 * event at the end of its trip is appended to the last ones, which the ledger
 * remembers. One that arrives late is spliced in between its neighbours in
 * the graph, alone or with others that have the same neighbours. A moved event
 * (revise.ts), and the last event when it is sent again, are linked again the
 * same way.
 *
 * The functions that return nothing issue their statements without waiting
 * for the answers (`GraphClient.transaction`).
 */

/** An event as the chains see it: ordered by `(t, seq)`, and on `TRACK` when it has coordinates. */
export interface ChainNode {
  eventId: string
  t: number
  seq: string
  geo: { lat: number; lon: number } | null
}

/** Where the trip's chains start and end. */
export interface TripPointers {
  lastEventId?: string
  lastEventT?: number
  lastEventSeq?: string
  lastGeoEventId?: string
  lastGeoEventT?: number
  lastGeoEventSeq?: string
  lastGeoLat?: number
  lastGeoLon?: number
  firstEventId?: string
  firstEventT?: number
  firstEventSeq?: string
}

/**
 * The pointers an event moves. It becomes the last event, and the last located
 * one, when it is at or after the present one by `(t, seq)`, and the first
 * event when it is before the present one. In a trip without pointers it is
 * both the first event and the last.
 *
 * An event that a pointer names already does not move it when it is sent
 * again, and is spliced in like a late one, because its links can be missing.
 * On a replay into a kept graph, a move or a delete takes the pointers from the
 * graph (revise.ts), and they can name an event that the replay has yet to send
 * and that is not linked to what has arrived meanwhile.
 */
export function movedPointers(pointers: TripPointers, node: ChainNode): TripPointers {
  const { eventId, t, seq, geo } = node
  const moved: TripPointers = {}
  if (
    eventId !== pointers.lastEventId &&
    (pointers.lastEventT === undefined ||
      t > pointers.lastEventT ||
      (t === pointers.lastEventT && seq >= (pointers.lastEventSeq ?? '')))
  ) {
    moved.lastEventId = eventId
    moved.lastEventT = t
    moved.lastEventSeq = seq
  }
  if (
    geo &&
    eventId !== pointers.lastGeoEventId &&
    (pointers.lastGeoEventT === undefined ||
      t > pointers.lastGeoEventT ||
      (t === pointers.lastGeoEventT && seq >= (pointers.lastGeoEventSeq ?? '')))
  ) {
    moved.lastGeoEventId = eventId
    moved.lastGeoEventT = t
    moved.lastGeoEventSeq = seq
    moved.lastGeoLat = geo.lat
    moved.lastGeoLon = geo.lon
  }
  if (
    pointers.firstEventT === undefined ||
    t < pointers.firstEventT ||
    (t === pointers.firstEventT && seq < (pointers.firstEventSeq ?? ''))
  ) {
    moved.firstEventId = eventId
    moved.firstEventT = t
    moved.firstEventSeq = seq
  }
  return moved
}

/**
 * Whether an event that moves these pointers goes to the end of its trip: after
 * the last event, and after the last located one when it has coordinates. The
 * last located event is later than the last event when `just replay --reset`
 * cleared the pointers while a late event was being stored, which then moved
 * the one and not the other.
 */
export const isAtEnd = (node: ChainNode, moved: TripPointers): boolean =>
  moved.lastEventId !== undefined && (!node.geo || moved.lastGeoEventId !== undefined)

/**
 * Append an event at the end of its trip: `NEXT` from the last event, and
 * `TRACK` from the last located one when it has coordinates.
 */
export function appendNode(run: RunFn, node: ChainNode, last: TripPointers): void {
  if (last.lastEventId !== undefined) {
    extendChain(run, 'NEXT', { eventId: last.lastEventId, t: last.lastEventT! }, node)
  }
  if (node.geo && last.lastGeoEventId !== undefined) {
    const lastFix = { lat: last.lastGeoLat!, lon: last.lastGeoLon! }
    extendChain(run, 'TRACK', { eventId: last.lastGeoEventId, t: last.lastGeoEventT!, geo: lastFix }, node)
  }
}

/**
 * Link the last event of a chain to the new one, and delete the edges from the
 * last event that lead past the new one. A live trip has none. In a kept graph,
 * an event that arrived after a replay had ended part way is linked to the last
 * event of that replay, and the edge passes over the events it did not send.
 */
function extendChain(run: RunFn, edge: 'NEXT' | 'TRACK', last: LinkEnd, node: ChainNode): void {
  void run(
    `MATCH (:Event {eventId:$lastId})-[r:${edge}]->(later:Event)
     WHERE later.t > $t OR (later.t = $t AND later.seq > $seq) DELETE r`,
    { lastId: last.eventId, t: node.t, seq: node.seq },
  )
  link(run, edge, last, node)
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
  const [pred, succ, geoPred, geoSucc] = await Promise.all([
    neighborQuery(run, tripId, node, 'pred'),
    neighborQuery(run, tripId, node, 'succ'),
    node.geo ? neighborQuery(run, tripId, node, 'pred', true) : undefined,
    node.geo ? neighborQuery(run, tripId, node, 'succ', true) : undefined,
  ])
  return { pred, succ, geoPred, geoSucc }
}

/** The order of the chains, by `(t, seq)`. */
const byTime = (a: Pick<ChainNode, 't' | 'seq'>, b: Pick<ChainNode, 't' | 'seq'>): number =>
  a.t - b.t || (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0)

/**
 * Whether the node lies between the neighbours that `findNeighbors` returned
 * for another one. No other event of the trip lies there, so the two nodes
 * have the same neighbours, in `NEXT` and in `TRACK`.
 */
export const liesBetween = (node: ChainNode, { pred, succ }: Neighbors): boolean =>
  (!pred || byTime(pred, node) < 0) && (!succ || byTime(node, succ) < 0)

/**
 * Splice nodes that have the same neighbours between those, in the order of
 * `(t, seq)`: in `NEXT`, and the ones with coordinates in `TRACK`.
 *
 * The neighbours were found for the first node, so it is the only one that the
 * graph can hold already. Its old edges go: on a replay into a kept graph, one
 * of them can pass over an event that arrived since.
 */
export function spliceNodes(run: RunFn, nodes: ChainNode[], neighbors: Neighbors): void {
  dropEdges(run, nodes[0]!.eventId)
  const ordered = [...nodes].sort(byTime)
  const located = ordered.filter((node) => node.geo)
  spliceChain(run, 'NEXT', ordered, neighbors.pred, neighbors.succ)
  if (located.length > 0) spliceChain(run, 'TRACK', located, neighbors.geoPred, neighbors.geoSucc)
}

/**
 * Take a node out of the chains, and link the events on either side of it by
 * time. During a replay into a kept graph, events that arrived since can lie
 * between the node and the ones its edges lead to.
 */
export async function unlinkNode(run: RunFn, tripId: string, node: ChainNode): Promise<void> {
  const { pred, succ, geoPred, geoSucc } = await findNeighbors(run, tripId, node)
  dropEdges(run, node.eventId)
  spliceChain(run, 'NEXT', [], pred, succ)
  if (node.geo) spliceChain(run, 'TRACK', [], geoPred, geoSucc)
}

/** Delete the edges an event has in the chains. */
function dropEdges(run: RunFn, eventId: string): void {
  for (const edge of ['NEXT', 'TRACK'] as const) {
    void run(`MATCH (:Event {eventId:$eventId})-[r:${edge}]-(:Event) DELETE r`, { eventId })
  }
}

/** Point the trip's `FIRST` at the node, and at no other event. */
export function takeFirst(run: RunFn, tripId: string, eventId: string): void {
  void run(`MATCH (t:Trip {tripId:$tripId})-[f:FIRST]->(:Event) DELETE f`, { tripId })
  void run(
    `MATCH (t:Trip {tripId:$tripId}) MATCH (e:Event {eventId:$eventId})
     MERGE (t)-[:FIRST]->(e)`,
    { tripId, eventId },
  )
}

/** File the event under its local day, and give the day its place among the trip's days. */
export function wireDay(
  run: RunFn,
  tripId: string,
  eventId: string,
  day: string,
  tz: number | null,
): void {
  fileUnderDay(run, tripId, eventId, day, tz)
  placeDay(run, tripId, day)
}

/** File the event under its local day. A new day belongs to the trip from the statement that creates it. */
export function fileUnderDay(
  run: RunFn,
  tripId: string,
  eventId: string,
  day: string,
  tz: number | null,
): void {
  void run(
    `MERGE (d:Day {key:$dayKey})
     ON CREATE SET d.date = $day, d.tz = $tz
     WITH d
     MATCH (t:Trip {tripId:$tripId})
     MERGE (t)-[:COVERS]->(d)
     WITH d
     MATCH (e:Event {eventId:$eventId})
     MERGE (e)-[:ON]->(d)`,
    { dayKey: dayKeyOf(tripId, day), day, tz, tripId, eventId },
  )
}

/**
 * Give a day its place in the trip's chain of days, between the last day
 * before it and the first one after it. The statements find both themselves,
 * so none waits for an answer. They change nothing for a day that is in its
 * place, and repair a chain that a crash left without it.
 */
export function placeDay(run: RunFn, tripId: string, day: string): void {
  const params = { tripId, day, dayKey: dayKeyOf(tripId, day) }
  void run(
    `MATCH (:Trip {tripId:$tripId})-[:COVERS]->(p:Day)-[r:NEXT]->(s:Day)
     WHERE p.date < $day AND s.date > $day
     DELETE r`,
    params,
  )
  void run(
    `MATCH (:Trip {tripId:$tripId})-[:COVERS]->(p:Day) WHERE p.date < $day
     WITH p ORDER BY p.date DESC LIMIT 1
     MATCH (d:Day {key:$dayKey})
     MERGE (p)-[:NEXT]->(d)`,
    params,
  )
  void run(
    `MATCH (:Trip {tripId:$tripId})-[:COVERS]->(s:Day) WHERE s.date > $day
     WITH s ORDER BY s.date ASC LIMIT 1
     MATCH (d:Day {key:$dayKey})
     MERGE (d)-[:NEXT]->(s)`,
    params,
  )
}

const dayKeyOf = (tripId: string, day: string): string => `${tripId}#${day}`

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
 * pred→nodes→succ with recomputed weights, and distances on `TRACK`. In an
 * intact chain the edge deleted is the one between pred and succ. A replay
 * into a kept graph sends the two ends of a gap before the events in it, and
 * the fast path links those ends to each other from the reset pointers; the
 * event later spliced in next to either end removes that edge.
 */
function spliceChain(
  run: RunFn,
  edge: 'NEXT' | 'TRACK',
  nodes: ChainNode[],
  pred: Neighbor | undefined,
  succ: Neighbor | undefined,
): void {
  if (pred) {
    void run(`MATCH (:Event {eventId:$predId})-[r:${edge}]->(:Event) DELETE r`, {
      predId: pred.eventId,
    })
  }
  if (succ) {
    void run(`MATCH (:Event)-[r:${edge}]->(:Event {eventId:$succId}) DELETE r`, {
      succId: succ.eventId,
    })
  }
  const chain: LinkEnd[] = [
    ...(pred ? [linkEndOf(pred)] : []),
    ...nodes,
    ...(succ ? [linkEndOf(succ)] : []),
  ]
  for (let i = 1; i < chain.length; i += 1) link(run, edge, chain[i - 1]!, chain[i]!)
}

interface LinkEnd {
  eventId: string
  t: number
  /** needed on `TRACK` */
  geo?: { lat: number; lon: number } | null
}

const linkEndOf = ({ eventId, t, lat, lon }: Neighbor): LinkEnd => ({
  eventId,
  t,
  geo: { lat: lat!, lon: lon! },
})

/**
 * Link two events in a chain, with the time between them and, on `TRACK`, the
 * distance. Each is matched in a clause of its own, as in every statement that
 * stores an event: when one clause names both, the server adds a kilobyte of
 * notice about a cartesian product to its answer.
 */
function link(run: RunFn, edge: 'NEXT' | 'TRACK', from: LinkEnd, to: LinkEnd): void {
  const track = edge === 'TRACK'
  void run(
    `MATCH (p:Event {eventId:$predId}) MATCH (n:Event {eventId:$newId})
     MERGE (p)-[r:${edge}]->(n) SET r.dtSec = $dtSec${track ? ', r.meters = $meters' : ''}`,
    {
      predId: from.eventId,
      newId: to.eventId,
      dtSec: (to.t - from.t) / 1000,
      ...(track
        ? { meters: haversineMeters(from.geo!.lat, from.geo!.lon, to.geo!.lat, to.geo!.lon) }
        : {}),
    },
  )
}
