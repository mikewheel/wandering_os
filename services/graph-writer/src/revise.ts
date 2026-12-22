import {
  canDelete,
  canEditText,
  haversineMeters,
  type CanonicalType,
  type Envelope,
  type EventRevision,
  type RunFn,
} from '@wos/shared'
import { anchorToNearestFix } from './anchors.js'
import { labelForType } from './labels.js'
import type { RecomputedTrip, WriterPorts } from './writer.js'

interface Target {
  type: CanonicalType
  t: number
  lat: number | null
  lon: number | null
}

interface DeleteOutcome {
  refused?: boolean
  type?: CanonicalType
  recomputed?: RecomputedTrip
}

interface ChainEnd {
  eventId: string
  t: number
  lat: number
  lon: number
}

/**
 * Apply an event_edit or event_delete to the node it names. The merged
 * revision is already in the revision store, so a target that arrives later
 * picks it up there and a missing target needs nothing here.
 */
export async function applyRevision(
  env: Envelope,
  targetEventId: string,
  revision: EventRevision,
  ports: WriterPorts,
): Promise<void> {
  if (revision.deleted && (await deleteTarget(env.tripId, targetEventId, ports))) return
  if (revision.text !== undefined) {
    await editTarget(env.tripId, targetEventId, revision.text, ports)
  }
}

async function findTarget(
  run: RunFn,
  tripId: string | null,
  eventId: string,
): Promise<Target | undefined> {
  const [row] = await run(
    `MATCH (e:Event {eventId:$eventId})
     OPTIONAL MATCH (t:Trip)-[:INCLUDES]->(e)
     RETURN e.type AS type, e.t AS t, e.lat AS lat, e.lon AS lon, t.tripId AS tripId`,
    { eventId },
  )
  return row && row.tripId === tripId ? (row as unknown as Target) : undefined
}

async function editTarget(
  tripId: string | null,
  eventId: string,
  text: string,
  ports: WriterPorts,
): Promise<void> {
  const type = await ports.graph.transaction(async (run) => {
    const target = await findTarget(run, tripId, eventId)
    if (!target || !canEditText(target.type)) return undefined
    if (target.type === 'trip_start' && text.trim() === '') return undefined
    await run(
      text === ''
        ? `MATCH (e:Event {eventId:$eventId}) REMOVE e.text`
        : `MATCH (e:Event {eventId:$eventId}) SET e.text = $text`,
      { eventId, text },
    )
    if (target.type === 'trip_start') {
      await run(`MATCH (t:Trip {tripId:$tripId}) SET t.name = $text`, { tripId, text })
    } else if (target.type === 'trip_summary') {
      await run(`MATCH (t:Trip {tripId:$tripId}) SET t.summary = $text`, { tripId, text })
    }
    return target.type
  })
  if (tripId === null) return
  if (type === 'trip_start') await ports.ledger.updateTripState({ tripId, name: text })
  if (type === 'trip_summary') await ports.ledger.updateTripState({ tripId, summary: text })
}

/** Returns false when the target's type cannot be deleted. */
async function deleteTarget(
  tripId: string | null,
  eventId: string,
  ports: WriterPorts,
): Promise<boolean> {
  const outcome = await ports.graph.transaction(async (run): Promise<DeleteOutcome> => {
    const target = await findTarget(run, tripId, eventId)
    const type = target?.type
    if (type !== undefined && !canDelete(type)) return { refused: true }
    if (tripId === null) {
      if (type !== undefined) await removeNode(run, eventId)
      return {}
    }
    if (target) {
      await rejoinSpines(run, tripId, eventId)
      await reanchor(run, tripId, eventId)
      await removeEmptyDay(run, eventId)
      await removeNode(run, eventId)
    }
    // Recomputed even when the node is already gone: a crash after the graph
    // transaction leaves the ledger pointing to a node that no longer exists.
    return { recomputed: await recomputeTrip(run, tripId), type }
  })
  if (outcome.refused) return false
  if (tripId !== null) {
    if (outcome.recomputed) await ports.ledger.replaceRecomputed(tripId, outcome.recomputed)
    if (outcome.type) await ports.ledger.incrementTripCount(tripId, labelForType(outcome.type), -1)
  }
  return true
}

const removeNode = (run: RunFn, eventId: string) =>
  run(`MATCH (e:Event {eventId:$eventId}) DETACH DELETE e`, { eventId })

async function rejoinSpines(run: RunFn, tripId: string, eventId: string): Promise<void> {
  for (const edge of ['NEXT', 'TRACK'] as const) {
    const [before] = (await run(
      `MATCH (p:Event)-[:${edge}]->(:Event {eventId:$eventId})
       RETURN p.eventId AS eventId, p.t AS t, p.lat AS lat, p.lon AS lon LIMIT 1`,
      { eventId },
    )) as unknown as ChainEnd[]
    const [after] = (await run(
      `MATCH (:Event {eventId:$eventId})-[:${edge}]->(s:Event)
       RETURN s.eventId AS eventId, s.t AS t, s.lat AS lat, s.lon AS lon LIMIT 1`,
      { eventId },
    )) as unknown as ChainEnd[]
    if (before && after) {
      const track = edge === 'TRACK'
      await run(
        `MATCH (p:Event {eventId:$before}), (s:Event {eventId:$after})
         MERGE (p)-[r:${edge}]->(s) SET r.dtSec = $dtSec${track ? ', r.meters = $meters' : ''}`,
        {
          before: before.eventId,
          after: after.eventId,
          dtSec: (after.t - before.t) / 1000,
          ...(track
            ? { meters: haversineMeters(before.lat, before.lon, after.lat, after.lon) }
            : {}),
        },
      )
    }
    if (edge === 'NEXT' && after) {
      await run(
        `MATCH (t:Trip {tripId:$tripId})-[:FIRST]->(:Event {eventId:$eventId})
         MATCH (s:Event {eventId:$after})
         MERGE (t)-[:FIRST]->(s)`,
        { tripId, eventId, after: after.eventId },
      )
    }
  }
}

/** Events that borrowed their place from the deleted fix take the next nearest one. */
async function reanchor(run: RunFn, tripId: string, eventId: string): Promise<void> {
  const anchored = await run(
    `MATCH (e:Event)-[:AT]->(:Event {eventId:$eventId}) RETURN e.eventId AS eventId, e.t AS t`,
    { eventId },
  )
  for (const row of anchored) {
    await anchorToNearestFix(run, tripId, row.eventId as string, row.t as number, eventId)
  }
}

async function removeEmptyDay(run: RunFn, eventId: string): Promise<void> {
  const [day] = await run(
    `MATCH (:Event {eventId:$eventId})-[:ON]->(d:Day)
     OPTIONAL MATCH (other:Event)-[:ON]->(d) WHERE other.eventId <> $eventId
     RETURN d.key AS key, count(other) AS others`,
    { eventId },
  )
  if (!day || (day.others as number) > 0) return
  await run(
    `MATCH (p:Day)-[:NEXT]->(:Day {key:$key})-[:NEXT]->(s:Day) MERGE (p)-[:NEXT]->(s)`,
    { key: day.key },
  )
  await run(`MATCH (d:Day {key:$key}) DETACH DELETE d`, { key: day.key })
}

async function recomputeTrip(run: RunFn, tripId: string): Promise<RecomputedTrip> {
  const edgeOfTrip = async (order: 'ASC' | 'DESC', geoOnly: boolean) => {
    const [row] = await run(
      `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(e:Event)
       WHERE NOT e:Stay ${geoOnly ? 'AND e:Geo' : ''}
       RETURN e.eventId AS eventId, e.t AS t, e.seq AS seq, e.lat AS lat, e.lon AS lon
       ORDER BY e.t ${order}, e.seq ${order} LIMIT 1`,
      { tripId },
    )
    return row as { eventId: string; t: number; seq: string | null; lat: number; lon: number } | undefined
  }
  const [summary] = await run(
    `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(e:Event {type:'trip_summary'})
     RETURN e.text AS text ORDER BY e.t DESC, e.seq DESC LIMIT 1`,
    { tripId },
  )
  const summaryText = summary && ((summary.text as string | null) ?? '')
  await run(
    summaryText === undefined
      ? `MATCH (t:Trip {tripId:$tripId}) REMOVE t.summary`
      : `MATCH (t:Trip {tripId:$tripId}) SET t.summary = $summaryText`,
    { tripId, summaryText: summaryText ?? null },
  )
  const last = await edgeOfTrip('DESC', false)
  const lastGeo = await edgeOfTrip('DESC', true)
  const first = await edgeOfTrip('ASC', false)
  if (first) {
    // A replay into a graph that still holds the trip can leave FIRST on an
    // event sent before the trip's first one, which then no longer moves it.
    await run(
      `MATCH (t:Trip {tripId:$tripId})-[f:FIRST]->(e:Event) WHERE e.eventId <> $eventId DELETE f`,
      { tripId, eventId: first.eventId },
    )
    await run(
      `MATCH (t:Trip {tripId:$tripId}), (e:Event {eventId:$eventId}) MERGE (t)-[:FIRST]->(e)`,
      { tripId, eventId: first.eventId },
    )
  }
  return {
    lastEventId: last?.eventId,
    lastEventT: last?.t,
    lastEventSeq: last && (last.seq ?? ''),
    lastGeoEventId: lastGeo?.eventId,
    lastGeoEventT: lastGeo?.t,
    lastGeoEventSeq: lastGeo && (lastGeo.seq ?? ''),
    lastGeoLat: lastGeo?.lat,
    lastGeoLon: lastGeo?.lon,
    firstEventId: first?.eventId,
    firstEventT: first?.t,
    firstEventSeq: first && (first.seq ?? ''),
    summary: summaryText,
  }
}
