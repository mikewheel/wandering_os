import type { RunFn } from '@wos/shared'
import type { ContextEvent, ContextTrip } from './context.js'
import type { AskedGap, GapEvent } from './gaps.js'

/**
 * Graph reads for the responder (PRD §8.1). All queries stay inside the
 * openCypher common subset (§6.2 dialect note) and go through the shared
 * GraphClient's read path.
 */

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined)

export async function fetchTripHeader(read: RunFn, tripId: string): Promise<ContextTrip | null> {
  const rows = await read(
    `MATCH (t:Trip {tripId:$tripId})
     RETURN t.name AS name, t.startedAt AS startedAt, t.endedAt AS endedAt,
            t.status AS status, t.summary AS summary, t.tz AS tz
     LIMIT 1`,
    { tripId },
  )
  const row = rows[0]
  if (!row) return null
  return {
    name: str(row.name),
    startedAt: str(row.startedAt),
    endedAt: str(row.endedAt),
    status: str(row.status),
    summary: str(row.summary),
    tz: num(row.tz) ?? null,
  }
}

/**
 * The last `limit` trip events (excluding the asking event and derived
 * stays), ascending. Coordinates come from the node itself or its AT anchor
 * (§8.1: "coords from node or AT anchor"). Of several anchors, which graph
 * writes that overlapped can leave, the nearest in time counts.
 */
export async function fetchRecentEvents(
  read: RunFn,
  tripId: string,
  excludeEventId: string,
  limit = 20,
): Promise<ContextEvent[]> {
  const rows = await read(
    `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(e:Event)
     WHERE e.eventId <> $excludeEventId AND NOT e:Stay
     WITH e ORDER BY e.t DESC, e.seq DESC LIMIT ${Math.trunc(limit)}
     OPTIONAL MATCH (e)-[at:AT]->(g:Geo)
     WITH e, g, at.dtSec AS anchorSec ORDER BY anchorSec, g.t, g.eventId
     WITH e, head(collect(g)) AS g
     RETURN e.type AS type, e.t AS t, e.text AS text,
            coalesce(e.lat, g.lat) AS lat, coalesce(e.lon, g.lon) AS lon
     ORDER BY e.t DESC, e.seq DESC`,
    { tripId, excludeEventId },
  )
  return rows
    .map((row) => ({
      type: str(row.type) ?? 'note',
      t: num(row.t) ?? 0,
      text: str(row.text) ?? null,
      lat: num(row.lat) ?? null,
      lon: num(row.lon) ?? null,
    }))
    .reverse()
}

/** Every trip event (minus derived stays) in spine order — gap-finder input. */
export async function fetchTripEvents(read: RunFn, tripId: string): Promise<GapEvent[]> {
  const rows = await read(
    `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(e:Event)
     WHERE NOT e:Stay
     RETURN e.eventId AS eventId, e.type AS type, e.t AS t, e.text AS text,
            e.lat AS lat, e.lon AS lon
     ORDER BY e.t ASC, e.seq ASC`,
    { tripId },
  )
  return rows.map((row) => ({
    eventId: str(row.eventId) ?? '',
    type: str(row.type) ?? 'note',
    t: num(row.t) ?? 0,
    text: str(row.text) ?? null,
    lat: num(row.lat) ?? null,
    lon: num(row.lon) ?? null,
  }))
}

/**
 * Interview gaps already asked about, per the trip's Reply nodes (PRD §8.1).
 * The graph-writer whitelists meta.gapStart/gapEnd onto Reply nodes
 * (graph-writer labels.ts); emit.ts still recovers asked gaps from the
 * responder's own inbox writes (covers replies not yet graphed), and
 * respond.ts unions the two.
 */
export async function fetchGraphAskedGaps(read: RunFn, tripId: string): Promise<AskedGap[]> {
  const rows = await read(
    `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(r:Reply)
     WHERE r.gapStart IS NOT NULL AND r.gapEnd IS NOT NULL
     RETURN r.gapStart AS gapStart, r.gapEnd AS gapEnd`,
    { tripId },
  )
  return rows.flatMap((row) => {
    const gapStart = str(row.gapStart)
    const gapEnd = str(row.gapEnd)
    return gapStart && gapEnd ? [{ gapStart, gapEnd }] : []
  })
}
