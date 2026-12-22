import type { RunFn } from '@wos/shared'
import type { ChainNode } from './chains.js'

/**
 * AT anchoring (§6.1): a non-Geo event borrows its place from the
 * nearest-in-time fix within 15 min. The tie-break is deterministic, so
 * arrival order does not matter. `excludeId` is a fix about to be deleted.
 */
export async function anchorToNearestFix(
  run: RunFn,
  tripId: string,
  eventId: string,
  t: number,
  excludeId: string | null = null,
): Promise<void> {
  await run(
    `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(g:Geo)
     WHERE NOT g:Stay AND abs(g.t - $t) <= 900000 AND ($excludeId IS NULL OR g.eventId <> $excludeId)
     WITH g ORDER BY abs(g.t - $t) ASC, g.t ASC, g.eventId ASC LIMIT 1
     MATCH (e:Event {eventId:$eventId})
     MERGE (e)-[at:AT]->(g) SET at.dtSec = abs($t - g.t) / 1000.0`,
    { tripId, eventId, t, excludeId },
  )
}

/**
 * A fix takes over the anchors of the events within 15 min that it is nearer
 * to, by the same tie-break, so the order in which fixes arrive does not matter.
 */
export async function takeOverAnchors(
  run: RunFn,
  tripId: string,
  geoId: string,
  t: number,
): Promise<void> {
  await run(
    `MATCH (gNew:Event {eventId:$geoId})
     MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(e:Event)
     WHERE NOT e:Geo AND e.eventId <> $geoId AND abs(e.t - $t) <= 900000
     OPTIONAL MATCH (e)-[old:AT]->(g:Geo)
     WITH gNew, e, old, g, abs(e.t - $t) / 1000.0 AS newDt
     WHERE old IS NULL
        OR newDt < old.dtSec
        OR (newDt = old.dtSec AND ($t < g.t OR ($t = g.t AND gNew.eventId < g.eventId)))
     DELETE old
     CREATE (e)-[:AT {dtSec: newDt}]->(gNew)`,
    { tripId, geoId, t },
  )
}

/** An event without coordinates is anchored to its nearest fix; one with coordinates takes over anchors. */
export async function anchorNode(run: RunFn, tripId: string, node: ChainNode): Promise<void> {
  if (node.geo) await takeOverAnchors(run, tripId, node.eventId, node.t)
  else await anchorToNearestFix(run, tripId, node.eventId, node.t)
}
