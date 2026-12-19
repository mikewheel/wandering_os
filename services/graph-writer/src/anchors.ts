import type { RunFn } from '@wos/shared'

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
