import {
  botReplyIdFor,
  canClearPlace,
  canDelete,
  canEditText,
  canMove,
  haversineMeters,
  localDayOf,
  type CanonicalType,
  type Envelope,
  type EventRevision,
  type GraphClient,
  type Place,
  type RunFn,
} from '@wos/shared'
import { anchorNode, anchorToNearestFix } from './anchors.js'
import { findNeighbors, spliceNodes, takeFirst, wireDay, type ChainNode } from './chains.js'
import { labelForType } from './labels.js'
import type { RecomputedTrip, WriterPorts } from './writer.js'

interface Target {
  type: CanonicalType
  createdAt: string
  t: number
  seq: string | null
  lat: number | null
  lon: number | null
  tzOffsetMin: number | null
  /** the date of the node's day */
  day: string | null
}

interface DeleteOutcome {
  refused?: boolean
  type?: CanonicalType
  recomputed?: RecomputedTrip
  fixT?: number | null
  staysRemoved?: string[]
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
 * picks it up there and a missing target needs nothing here. A delete also
 * removes the bot replies to the target.
 */
export async function applyRevision(
  env: Envelope,
  targetEventId: string,
  revision: EventRevision,
  ports: WriterPorts,
): Promise<void> {
  if (revision.deleted) {
    await deleteReplies(env.tripId, targetEventId, ports)
    if (await deleteTarget(env.tripId, targetEventId, revision, ports)) return
  }
  if (revision.text !== undefined) {
    await editTarget(env.tripId, targetEventId, revision.text, ports)
  }
  if (isMove(revision)) await moveTarget(env.tripId, targetEventId, revision, ports)
}

/**
 * Remove the bot replies to a deleted question (shared/src/revisions.ts), each
 * as a delete of its own, and log them as `replies removed`. A reply is found
 * by the question its node names in `replyTo`, by its `REPLIES_TO` edge, or by
 * its eventId, which the responder derives from the question's
 * (`botReplyIdFor`). Older versions stored replies without `replyTo`, so the
 * id finds the ones without an edge: an untripped reply, and a reply whose
 * question an older version deleted. The replies go before the question: a
 * crash in between leaves the question and the remaining replies to the
 * redelivery.
 */
async function deleteReplies(
  tripId: string | null,
  questionId: string,
  ports: WriterPorts,
): Promise<void> {
  const rows = await ports.graph.read(
    `MATCH (r:Reply) WHERE r.replyTo = $questionId OR r.eventId = $replyId
     RETURN r.eventId AS eventId
     UNION
     MATCH (r:Reply)-[:REPLIES_TO]->(:Event {eventId:$questionId})
     RETURN r.eventId AS eventId`,
    { questionId, replyId: botReplyIdFor(questionId) },
  )
  const replyIds = rows.map((row) => row.eventId as string).sort()
  if (replyIds.length === 0) return
  for (const replyId of replyIds) await removeEvent(tripId, replyId, ports)
  ports.log?.info('replies removed', { tripId, eventId: questionId, replyIds })
}

/**
 * Remove an event's node as its delete would, whether or not the node is in
 * the graph: the spines are rejoined, its anchors move and the trip's pointers
 * are recomputed. Used for a bot reply whose question has a delete. A reply
 * has no coordinates, so no stay goes with it, and the question's row in the
 * ledger stands for both.
 */
export async function removeEvent(
  tripId: string | null,
  eventId: string,
  ports: WriterPorts,
): Promise<void> {
  await deleteTarget(tripId, eventId, { deleted: true, fixT: null }, ports)
}

/** Whether the merged revision gives its target a new time or place. */
export const isMove = (revision: EventRevision): boolean =>
  revision.createdAt !== undefined || revision.place !== undefined

async function findTarget(
  run: RunFn,
  tripId: string | null,
  eventId: string,
): Promise<Target | undefined> {
  const [row] = await run(
    `MATCH (e:Event {eventId:$eventId})
     OPTIONAL MATCH (t:Trip)-[:INCLUDES]->(e)
     OPTIONAL MATCH (e)-[:ON]->(d:Day)
     RETURN e.type AS type, e.createdAt AS createdAt, e.t AS t, e.seq AS seq, e.lat AS lat,
            e.lon AS lon, e.tzOffsetMin AS tzOffsetMin, t.tripId AS tripId, d.date AS day`,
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

/**
 * Returns false when the target's type cannot be deleted. A target captured
 * with coordinates takes the stays around it along (shared/src/stays.ts). The
 * ledger holds its capture time before any stay is looked for: a stay stored
 * at the same moment by the derived-topic trigger then reads the time after
 * its own commit, so one side or the other removes it.
 *
 * The API stores that time with the delete. Where the ledger still lacks it,
 * it is stored here, from the event as the API received it: Flink computed the
 * stays from events as captured, and the node holds any later edit. The node
 * stands in for an `EV#` row without the time or `located`; an older row gets
 * `located` before an edit first changes the node's place (moveTarget,
 * writeEnvelope).
 */
async function deleteTarget(
  tripId: string | null,
  eventId: string,
  revision: EventRevision,
  ports: WriterPorts,
): Promise<boolean> {
  const capture = revision.fixT === undefined ? await ports.ledger.captureOf(eventId) : undefined
  const outcome = await ports.graph.transaction(async (run): Promise<DeleteOutcome> => {
    const target = await findTarget(run, tripId, eventId)
    const type = target?.type
    if (type !== undefined && !canDelete(type)) return { refused: true }
    let fixT = revision.fixT
    if (target && capture) {
      const located = capture.located ?? coordinatesOf(target) !== null
      fixT = located ? (capture.t ?? target.t) : null
      await ports.revisions.recordDeletedFix(tripId, eventId, fixT)
    }
    const removeStays = async () =>
      typeof fixT === 'number' ? await removeStaysAround(run, tripId, fixT) : []
    if (tripId === null) {
      if (type !== undefined) await removeNode(run, eventId)
      return { fixT, staysRemoved: await removeStays() }
    }
    if (target) {
      await rejoinSpines(run, tripId, eventId)
      await reanchor(run, tripId, eventId)
      await removeEmptyDay(run, eventId)
      await removeNode(run, eventId)
    }
    const staysRemoved = await removeStays()
    // Recomputed even when the node is already gone: a crash after the graph
    // transaction leaves the ledger pointing to a node that no longer exists.
    return { recomputed: await recomputeTrip(run, tripId), type, fixT, staysRemoved }
  })
  if (outcome.refused) return false
  if (tripId !== null) {
    if (outcome.recomputed) await ports.ledger.replaceRecomputed(tripId, outcome.recomputed)
    if (outcome.type) await ports.ledger.incrementTripCount(tripId, labelForType(outcome.type), -1)
  }
  await recordRemovedStays(ports, { tripId, eventId }, outcome.staysRemoved ?? [], outcome.fixT ?? undefined)
  return true
}

/**
 * Give the node the time and place of its merged revision: unlink it from
 * NEXT, TRACK, FIRST, its day and its anchors, set the new values, and link
 * it again as a late arrival is linked, all in one transaction; then
 * recompute the trip's pointers. It unlinks and links on every run, so a
 * redelivery, a crash before the ledger write and a later edit of the same
 * event all end in the same graph.
 *
 * At an unchanged time the node stays on its day. A new time files it under
 * the local day at the event's own offset: `tzOffsetMin` when given, else the
 * node's, else the trip's, which stands in for a node written before nodes
 * stored their offset.
 */
export async function moveTarget(
  tripId: string | null,
  eventId: string,
  revision: EventRevision,
  ports: WriterPorts,
  tzOffsetMin?: number | null,
): Promise<void> {
  const state = tripId === null ? undefined : await ports.ledger.getTripState(tripId)
  const capture = revision.place === undefined ? undefined : await ports.ledger.captureOf(eventId)
  const recomputed = await ports.graph.transaction(async (run) => {
    const target = await findTarget(run, tripId, eventId)
    if (!target || !canMove(target.type)) return undefined
    const createdAt = revision.createdAt ?? target.createdAt
    const t = Date.parse(createdAt)
    // a location event records a place, so an edit cannot clear it
    const keepsPlace = revision.place === null && !canClearPlace(target.type)
    const place = keepsPlace ? undefined : revision.place
    if (place !== undefined && capture && capture.located === undefined) {
      // An EV# row from before the API recorded `located` gets it from the
      // node while the node still has the place it was captured with.
      await ports.ledger.recordLocated(eventId, coordinatesOf(target) !== null)
    }
    if (tripId === null) {
      await setPosition(run, eventId, createdAt, t, place)
      return undefined
    }
    const anchored = await run(
      `MATCH (e:Event)-[:AT]->(:Event {eventId:$eventId}) RETURN e.eventId AS eventId, e.t AS t`,
      { eventId },
    )
    await run(`MATCH (:Event {eventId:$eventId})-[r:AT]->(:Event) DELETE r`, { eventId })
    await rejoinSpines(run, tripId, eventId)
    for (const edge of ['NEXT', 'TRACK'] as const) {
      await run(`MATCH (:Event {eventId:$eventId})-[r:${edge}]-(:Event) DELETE r`, { eventId })
    }
    await run(`MATCH (:Trip)-[f:FIRST]->(:Event {eventId:$eventId}) DELETE f`, { eventId })
    const offset = tzOffsetMin ?? target.tzOffsetMin
    const day =
      t === target.t && target.day !== null ? target.day : localDayOf(createdAt, offset, state?.tz)
    await leaveDay(run, eventId, `${tripId}#${day}`)

    await setPosition(run, eventId, createdAt, t, place)
    const geo = place === undefined ? coordinatesOf(target) : place
    const node: ChainNode = { eventId, t, seq: target.seq ?? '', geo }
    const neighbors = await findNeighbors(run, tripId, node)
    spliceNodes(run, [node], neighbors)
    if (!neighbors.pred) takeFirst(run, tripId, eventId)
    wireDay(run, tripId, eventId, day, offset ?? state?.tz ?? null)
    // The events anchored to the node take the nearest other fix before their
    // edge to it goes, so that where each statement commits alone (Neptune),
    // a redelivery after a cut still finds them; the node, if it is still a
    // fix, then takes back those it is nearest to.
    for (const row of anchored) {
      anchorToNearestFix(run, tripId, row.eventId as string, row.t as number, eventId)
    }
    await run(`MATCH (:Event)-[r:AT]->(:Event {eventId:$eventId}) DELETE r`, { eventId })
    anchorNode(run, tripId, node)
    return recomputeTrip(run, tripId)
  })
  if (tripId !== null && recomputed) await ports.ledger.replaceRecomputed(tripId, recomputed)
}

const coordinatesOf = (target: Target): Place | null =>
  target.lat !== null && target.lon !== null ? { lat: target.lat, lon: target.lon } : null

/** The new time, and the new place when there is one; altitude and accuracy went with the old place. */
async function setPosition(
  run: RunFn,
  eventId: string,
  createdAt: string,
  t: number,
  place: Place | null | undefined,
): Promise<void> {
  await run(`MATCH (e:Event {eventId:$eventId}) SET e.createdAt = $createdAt, e.t = $t`, {
    eventId,
    createdAt,
    t,
  })
  if (place === null) {
    await run(
      `MATCH (e:Event {eventId:$eventId}) REMOVE e:Geo REMOVE e.lat, e.lon, e.alt, e.hAcc`,
      { eventId },
    )
  } else if (place !== undefined) {
    await run(
      `MATCH (e:Event {eventId:$eventId})
       SET e:Geo SET e.lat = $lat, e.lon = $lon REMOVE e.alt, e.hAcc`,
      { eventId, lat: place.lat, lon: place.lon },
    )
  }
}

/** Take the node off its day when it moves to another; the day goes when nothing else is on it. */
async function leaveDay(run: RunFn, eventId: string, dayKey: string): Promise<void> {
  const [current] = await run(
    `MATCH (:Event {eventId:$eventId})-[:ON]->(d:Day) RETURN d.key AS key`,
    { eventId },
  )
  if (!current || current.key === dayKey) return
  await removeEmptyDay(run, eventId)
  await run(`MATCH (:Event {eventId:$eventId})-[r:ON]->(:Day) DELETE r`, { eventId })
}

/**
 * After the graph transaction: lower the trip's `count_Stay` by the stays
 * removed, and log their ids with the event whose handling removed them and,
 * when known, the capture time that matched.
 */
export async function recordRemovedStays(
  ports: WriterPorts,
  by: Pick<Envelope, 'tripId' | 'eventId'>,
  stayIds: string[],
  fixT?: number,
): Promise<void> {
  if (stayIds.length === 0) return
  if (by.tripId !== null) await ports.ledger.incrementTripCount(by.tripId, 'Stay', -stayIds.length)
  ports.log?.info('stays removed', {
    tripId: by.tripId,
    eventId: by.eventId,
    ...(fixT === undefined ? {} : { fixT }),
    stayIds,
  })
}

/** Where a stay ends: its exact end, or its start plus its rounded duration for a stay stored without one. */
const STAY_END = 's.t + coalesce(s.durationMin, 0) * 60000'

/**
 * Remove the stays whose window holds `t`, the capture time of a deleted event
 * that had coordinates: those of the trip, or the untripped ones when tripId
 * is null. Returns the ids of the stays removed.
 */
export async function removeStaysAround(run: RunFn, tripId: string | null, t: number): Promise<string[]> {
  const rows = await run(
    tripId === null
      ? `MATCH (s:Stay) WHERE s.t <= $t AND coalesce(s.endT, ${STAY_END}) >= $t
         OPTIONAL MATCH (trip:Trip)-[:INCLUDES]->(s)
         WITH s, trip WHERE trip IS NULL
         RETURN s.eventId AS eventId`
      : `MATCH (:Trip {tripId:$tripId})-[:INCLUDES]->(s:Stay)
         WHERE s.t <= $t AND coalesce(s.endT, ${STAY_END}) >= $t
         RETURN s.eventId AS eventId`,
    { tripId, t },
  )
  return removeStayNodes(run, rows)
}

/** Remove one stay, and its day when nothing else is on it. Returns its id when it was in the graph. */
export async function removeStay(run: RunFn, eventId: string): Promise<string[]> {
  const rows = await run(`MATCH (s:Stay {eventId:$eventId}) RETURN s.eventId AS eventId`, { eventId })
  return removeStayNodes(run, rows)
}

async function removeStayNodes(run: RunFn, rows: Record<string, unknown>[]): Promise<string[]> {
  const ids = rows.map((row) => row.eventId as string)
  for (const id of ids) await removeStayNode(run, id)
  return ids
}

async function removeStayNode(run: RunFn, eventId: string): Promise<void> {
  await removeEmptyDay(run, eventId)
  await removeNode(run, eventId)
}

const removeNode = (run: RunFn, eventId: string) =>
  run(`MATCH (e:Event {eventId:$eventId}) DETACH DELETE e`, { eventId })

/**
 * Nodes removed per transaction when a trip is deleted. Neo4j holds a
 * transaction's changes in memory until it commits, and a long trip has tens
 * of thousands of nodes.
 */
export const TRIP_REMOVAL_BATCH = 1000

/**
 * Remove a deleted trip: its events, stays and days in batches, then the
 * `:Trip` node together with anything a concurrent write attached to it since
 * the last batch. The node goes last, so a crash part way leaves no event
 * without its trip, where it would read as an untripped capture. Returns the
 * number of nodes removed.
 */
export async function removeTrip(graph: GraphClient, tripId: string): Promise<number> {
  const removedBy = (rows: Record<string, unknown>[]) => Number(rows[0]?.removed ?? 0)
  let removed = 0
  for (;;) {
    const batch = await graph.transaction(async (run) =>
      removedBy(
        await run(
          `MATCH (:Trip {tripId:$tripId})-[:INCLUDES|COVERS]->(n)
           WITH DISTINCT n LIMIT ${TRIP_REMOVAL_BATCH}
           DETACH DELETE n
           RETURN count(*) AS removed`,
          { tripId },
        ),
      ),
    )
    removed += batch
    if (batch < TRIP_REMOVAL_BATCH) break
  }
  return (
    removed +
    (await graph.transaction(async (run) => {
      const attached = await run(
        `MATCH (:Trip {tripId:$tripId})-[:INCLUDES|COVERS]->(n)
         WITH DISTINCT n DETACH DELETE n
         RETURN count(*) AS removed`,
        { tripId },
      )
      const trip = await run(
        `MATCH (t:Trip {tripId:$tripId}) DETACH DELETE t RETURN count(*) AS removed`,
        { tripId },
      )
      return removedBy(attached) + removedBy(trip)
    }))
  )
}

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
    anchorToNearestFix(run, tripId, row.eventId as string, row.t as number, eventId)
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
