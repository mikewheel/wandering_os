import {
  canMove,
  deletedFixTimes,
  geoOf,
  haversineMeters,
  holdsDeletedFix,
  holdsPage,
  isBotEvent,
  isImported,
  isRevision,
  localDayOf,
  questionOf,
  reviseEnvelope,
  revisionOf,
  stayWindowOf,
  withQuestionDelete,
  type Envelope,
  type EventRevision,
  type GraphClient,
  type Logger,
  type RevisionStore,
  type RunFn,
} from '@wos/shared'
import { anchorNode } from './anchors.js'
import {
  findNeighbors,
  spliceNode,
  takeFirst,
  wireDay,
  type ChainNode,
  type Neighbors,
} from './chains.js'
import { labelsFor, nodePropsFor } from './labels.js'
import {
  applyRevision,
  isMove,
  moveTarget,
  recordRemovedStays,
  removeEvent,
  removeStay,
  removeStaysAround,
  removeTrip,
} from './revise.js'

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

/** Everything a delete or a move recomputes from the graph. */
export interface RecomputedTrip extends TripPointers {
  summary?: string
}

/** The capture time in epoch ms, and whether the event came with coordinates; each absent when unknown. */
export interface Capture {
  t?: number
  located?: boolean
}

/** Chain pointers + trip window kept in the ledger (PRD §5.7) so the live-capture fast path needs no graph reads. */
export interface TripState extends TripPointers {
  tripId: string
  name?: string
  startedAt?: string
  endedAt?: string
  summary?: string
  tz?: number | null
  status?: 'live' | 'archived'
  /** written from a `trip_start` that holds the trip's page (PRD §9.3) */
  publishWhileLive?: false
  /** Set by a trip_delete (shared/src/tripTombstones.ts): every later event of the trip is ignored. */
  deletedAt?: string
}

export interface WriterLedger {
  /** graphedAt marker — a field of our own so the archiver can't clobber it. */
  hasGraphed(eventId: string): Promise<boolean>
  markGraphed(eventId: string): Promise<void>
  /** The event as the API received it, from its `EV#` row, which edits leave as it was. */
  captureOf(eventId: string): Promise<Capture>
  /**
   * Fill in `located` on an `EV#` row that the API wrote before it recorded
   * the flag; a row that has it, and a missing row, are left as they are.
   */
  recordLocated(eventId: string, located: boolean): Promise<void>
  /** Strongly consistent, so a trip deleted a moment ago reads as deleted. */
  getTripState(tripId: string): Promise<TripState | undefined>
  /** The trip's tombstone: `deletedAt`, of which a repeat keeps the first, and `visibility: hidden`. */
  recordTripDeleted(tripId: string, at: string): Promise<void>
  /**
   * SET of the fields given. Pass only what changed: the API writes the same
   * row (hide, rename, publish stamps) and must not be overwritten with a
   * value read earlier. Counts are atomic ADDs.
   */
  updateTripState(changes: TripState): Promise<void>
  /** Replace every recomputed field; an undefined one is removed. Used after a delete or a move. */
  replaceRecomputed(tripId: string, recomputed: RecomputedTrip): Promise<void>
  /**
   * Atomic per-label counter. Stays arrive on the derived topic concurrently
   * with the events topic; an atomic ADD keeps them from racing the
   * read-modify-write of the pointer fields.
   */
  incrementTripCount(tripId: string, label: string, by?: number): Promise<void>
}

export interface WriterPorts {
  graph: GraphClient
  ledger: WriterLedger
  /** edits and deletes, including those that arrive before their target */
  revisions: RevisionStore
  produceBotJob: (envelope: Envelope) => Promise<void>
  /** Receives `stays removed`, one line for each event whose handling removed stays. */
  log?: Logger
}

export type WriteOutcome = 'graphed' | 'duplicate' | 'ignored'

const seqOf = (env: Envelope): string => env.seq ?? ''

/**
 * Write one envelope into the graph (PRD §6.2): append fast path when the
 * event is at (or past) the head of the trip's temporal spine, splice
 * otherwise. Everything runs in one transaction (aura) / one sequential unit
 * (neptune); per-trip ordering is guaranteed by the partition key.
 *
 * An event_edit or event_delete changes its target's node. An event that was
 * already edited is written with its new text, time and place, and one
 * already deleted is never written.
 *
 * A bot reply counts as deleted once its question has a delete
 * (shared/src/revisions.ts). The delete removes the replies already in the
 * graph, and a reply that arrives afterwards is not written. An untripped
 * reply and its question's delete ride different partitions, so a reply reads
 * its question's revision again after its write commits.
 *
 * A stay is removed when a deleted event that had coordinates was captured
 * inside it (shared/src/stays.ts). The delete and the stay arrive on two
 * topics in either order, so each side writes its own fact and then looks for
 * the other's: a stay is checked against the ledger's deleted fixes before it
 * is written and again after it commits.
 *
 * A trip_delete removes its whole trip, and every event of a deleted trip that
 * arrives afterwards is ignored. A stay is checked against the trip's
 * tombstone again after it commits, for the same reason, and a stay of a
 * deleted trip removes what an earlier delivery of it stored.
 */
export async function writeEnvelope(original: Envelope, ports: WriterPorts): Promise<WriteOutcome> {
  if (await ports.ledger.hasGraphed(original.eventId)) {
    return 'duplicate'
  }

  if (original.type === 'trip_delete') return deleteTrip(original, ports)
  const saved = original.tripId === null ? undefined : await ports.ledger.getTripState(original.tripId)
  if (saved?.deletedAt !== undefined) {
    return original.type === 'stay'
      ? dropStayOfDeletedTrip(original, original.tripId!, ports)
      : ignore(original, ports)
  }

  if (isRevision(original)) {
    const { targetEventId } = revisionOf(original)!
    await ports.revisions.record(original)
    const merged = await ports.revisions.get(original.tripId, targetEventId)
    if (merged) await applyRevision(original, targetEventId, merged, ports)
    await ports.ledger.markGraphed(original.eventId)
    return 'graphed'
  }

  const revision = withQuestionDelete(
    await ports.revisions.get(original.tripId, original.eventId),
    await questionRevision(original, ports),
  )
  const env = reviseEnvelope(original, revision)
  if (env === null) {
    // It arrived after its delete, so the stays around it are removed now.
    if (geoOf(original)) await removeStaysAroundDeleted(original, ports)
    if (original.type === 'bot_reply') return dropReply(original, ports)
    await ports.ledger.markGraphed(original.eventId)
    return 'ignored'
  }

  const isStay = env.type === 'stay'
  if (isStay && (await liesOverDeletedFix(env, ports))) return dropStay(env, ports)
  const moves = revision !== undefined && isMove(revision) && canMove(env.type)
  if (moves) {
    // An older EV# row learns from the event as captured whether it had
    // coordinates, before the node takes the place the edit set.
    if (revision.place !== undefined) {
      await ports.ledger.recordLocated(original.eventId, geoOf(original) !== null)
    }
    // A node already in the graph, as on a redelivery or a replay into a
    // kept graph, may still be where it was captured: it is moved first.
    await moveTarget(env.tripId, env.eventId, revision, ports, env.tzOffsetMin)
  }

  const labels = labelsFor(env)
  const props = nodePropsFor(env)
  const t = props.t as number
  const geo = geoOf(env)

  if (!env.tripId) {
    // Untripped events exist as standalone nodes — no spines to maintain.
    await ports.graph.transaction(async (run) => {
      await mergeEventNode(run, labels, props)
      await linkReply(run, env)
    })
    if (isStay && (await liesOverDeletedFix(env, ports))) return dropStay(env, ports)
    if ((await questionRevision(env, ports))?.deleted) return dropReply(env, ports)
    await finish(original, ports)
    return 'graphed'
  }

  const tripId = env.tripId
  // A move has just recomputed the trip's pointers from the graph.
  const state: TripState = (moves ? await ports.ledger.getTripState(tripId) : saved) ?? { tripId }
  const day = localDayOf(env.createdAt, env.tzOffsetMin, state.tz)
  const fastPath =
    state.lastEventT === undefined ||
    t > state.lastEventT ||
    (t === state.lastEventT && seqOf(env) >= (state.lastEventSeq ?? ''))

  const node: ChainNode = { eventId: env.eventId, t, seq: seqOf(env), geo }

  await ports.graph.transaction(async (run) => {
    // Splice needs its temporal neighbors BEFORE the new node exists (§6.2).
    let neighbors: Neighbors = {}
    if (!isStay && !fastPath) neighbors = await findNeighbors(run, tripId, node)

    await ensureTrip(run, env, state)
    await mergeEventNode(run, labels, props)
    await run(
      `MATCH (t:Trip {tripId:$tripId}), (e:Event {eventId:$eventId})
       MERGE (t)-[:INCLUDES]->(e)`,
      { tripId, eventId: env.eventId },
    )
    await wireDay(run, tripId, env.eventId, day, env.tzOffsetMin ?? state.tz ?? null)

    if (isStay) {
      // Stays span the track — INCLUDES/ON only (§6.2). No chains, no pointers.
      return
    }

    if (fastPath) {
      // lastEventId === env.eventId means WE are already the head: a crash
      // landed between the pointer write and markGraphed. Re-running the
      // chain writes would create a NEXT self-loop — skip them (the earlier
      // graph tx committed atomically).
      if (state.lastEventId !== undefined && state.lastEventId !== env.eventId) {
        await run(
          `MATCH (p:Event {eventId:$predId}), (n:Event {eventId:$newId})
           MERGE (p)-[r:NEXT]->(n) SET r.dtSec = $dtSec`,
          { predId: state.lastEventId, newId: env.eventId, dtSec: (t - state.lastEventT!) / 1000 },
        )
      } else if (state.lastEventId === undefined) {
        await run(
          `MATCH (t:Trip {tripId:$tripId}), (e:Event {eventId:$eventId})
           MERGE (t)-[:FIRST]->(e)`,
          { tripId, eventId: env.eventId },
        )
      }
      if (geo && state.lastGeoEventId !== undefined && state.lastGeoEventId !== env.eventId) {
        await run(
          `MATCH (p:Event {eventId:$predId}), (n:Event {eventId:$newId})
           MERGE (p)-[r:TRACK]->(n) SET r.dtSec = $dtSec, r.meters = $meters`,
          {
            predId: state.lastGeoEventId,
            newId: env.eventId,
            dtSec: (t - state.lastGeoEventT!) / 1000,
            meters: haversineMeters(state.lastGeoLat!, state.lastGeoLon!, geo.lat, geo.lon),
          },
        )
      }
    } else {
      await spliceNode(run, node, neighbors)
      // New-earliest event takes over FIRST (§6.2).
      if (state.firstEventT === undefined || isBefore(t, seqOf(env), state.firstEventT, state.firstEventSeq ?? '')) {
        await takeFirst(run, tripId, env.eventId)
      }
    }

    // AT anchoring (§6.1): non-Geo events anchor to the nearest-in-time Geo
    // within 15 min; a new Geo steals anchors it is strictly closer for
    // (deterministic tie-break keeps insertion order irrelevant).
    await anchorNode(run, tripId, node)
    await linkReply(run, env)
  })

  if (!isStay) {
    // Pointer/meta writes stay on the events-topic path only, which is
    // single-writer per trip (partition ordering); stays ride the derived
    // topic concurrently and must not read-modify-write this state.
    await ports.ledger.updateTripState({
      tripId,
      ...movedPointers(state, env, t, geo),
      ...tripFieldsFrom(env, state),
    })
  }
  // A stay rides another topic, so its trip can be deleted while it is stored.
  if (isStay && (await ports.ledger.getTripState(tripId))?.deletedAt !== undefined) {
    return dropStayOfDeletedTrip(env, tripId, ports)
  }
  await ports.ledger.incrementTripCount(tripId, labels[1]!)
  // Counted first, so the count stays right when a delete removes the stay in between.
  if (isStay && (await liesOverDeletedFix(env, ports))) return dropStay(env, ports)
  if ((await questionRevision(env, ports))?.deleted) return dropReply(env, ports)
  await finish(original, ports)
  return 'graphed'
}

const isBefore = (t1: number, seq1: string, t2: number, seq2: string): boolean =>
  t1 < t2 || (t1 === t2 && seq1 < seq2)

/** Whether the ledger holds the capture time of a deleted event that had coordinates inside the stay. */
async function liesOverDeletedFix(stay: Envelope, ports: WriterPorts): Promise<boolean> {
  return holdsDeletedFix(stayWindowOf(stay), deletedFixTimes(await ports.revisions.list(stay.tripId)))
}

/**
 * A stay behind a deleted fix is not kept. The node is removed in case an
 * earlier delivery stored it and stopped before its second look.
 */
async function dropStay(stay: Envelope, ports: WriterPorts): Promise<WriteOutcome> {
  const removed = await ports.graph.transaction((run) => removeStay(run, stay.eventId))
  await recordRemovedStays(ports, stay, removed)
  await ports.ledger.markGraphed(stay.eventId)
  return 'ignored'
}

/** The merged revision of the question a bot reply answers; undefined for other events. */
async function questionRevision(env: Envelope, ports: WriterPorts): Promise<EventRevision | undefined> {
  const question = questionOf(env.type, env.meta.replyTo)
  return question === undefined ? undefined : ports.revisions.get(env.tripId, question)
}

/**
 * A reply whose question has a delete is not kept. A node that this delivery,
 * an earlier one or a version without the rule stored is removed as a delete
 * removes it.
 */
async function dropReply(reply: Envelope, ports: WriterPorts): Promise<WriteOutcome> {
  await removeEvent(reply.tripId, reply.eventId, ports)
  await ports.ledger.markGraphed(reply.eventId)
  return 'ignored'
}

/** A bot reply's edge to its question. Absent when the question is not in the graph. */
async function linkReply(run: RunFn, env: Envelope): Promise<void> {
  if (env.type !== 'bot_reply' || typeof env.meta.replyTo !== 'string') return
  await run(
    `MATCH (r:Event {eventId:$replyId}), (q:Event {eventId:$questionId})
     MERGE (r)-[:REPLIES_TO]->(q)`,
    { replyId: env.eventId, questionId: env.meta.replyTo },
  )
}

/** An event of a deleted trip is marked graphed and left out of the graph. */
async function ignore(env: Envelope, ports: WriterPorts): Promise<WriteOutcome> {
  await ports.ledger.markGraphed(env.eventId)
  return 'ignored'
}

/**
 * Remove a whole trip (shared/src/tripTombstones.ts). The tombstone comes
 * first, so an event of the trip handled from then on is ignored, and a crash
 * part way leaves the rest of the removal to the redelivery.
 */
async function deleteTrip(env: Envelope, ports: WriterPorts): Promise<WriteOutcome> {
  const tripId = env.tripId! // the schema requires it
  await ports.ledger.recordTripDeleted(tripId, env.createdAt)
  const nodes = await removeTrip(ports.graph, tripId)
  await ports.ledger.replaceRecomputed(tripId, {})
  ports.log?.info('trip removed', { tripId, eventId: env.eventId, nodes })
  await ports.ledger.markGraphed(env.eventId)
  return 'graphed'
}

/**
 * A stay stored while its trip was being deleted. Its transaction can bring
 * the `:Trip` node back, or keep the stay after the node is gone, so both are
 * removed. Every later delivery of the stay runs this again, in case an
 * earlier one stored the stay and stopped before the removal finished.
 */
async function dropStayOfDeletedTrip(
  stay: Envelope,
  tripId: string,
  ports: WriterPorts,
): Promise<WriteOutcome> {
  await ports.graph.transaction((run) => removeStay(run, stay.eventId))
  await removeTrip(ports.graph, tripId)
  return ignore(stay, ports)
}

/** Record the capture time of a deleted event that had coordinates, then remove the stays around it. */
async function removeStaysAroundDeleted(original: Envelope, ports: WriterPorts): Promise<void> {
  const t = Date.parse(original.createdAt)
  await ports.revisions.recordDeletedFix(original.tripId, original.eventId, t)
  const removed = await ports.graph.transaction((run) => removeStaysAround(run, original.tripId, t))
  await recordRemovedStays(ports, original, removed, t)
}

async function finish(env: Envelope, ports: WriterPorts): Promise<void> {
  // Bot job BEFORE the graphed marker: a crash in between redelivers the
  // record and re-produces the job (the responder's deterministic reply
  // eventId dedupes), whereas the reverse order would lose the @bot ask
  // forever behind the duplicate short-circuit.
  if (isBotEvent(env)) {
    await ports.produceBotJob(env)
  }
  await ports.ledger.markGraphed(env.eventId)
}

async function mergeEventNode(
  run: RunFn,
  labels: string[],
  props: Record<string, string | number>,
): Promise<void> {
  // Labels can't be parameterized — they come from the §3.3 whitelist only.
  await run(`MERGE (e:Event {eventId:$eventId}) SET e:${labels.join(':')} SET e += $props`, {
    eventId: props.eventId,
    props,
  })
}

/** An imported trip is already over, and a late trip_start must not reopen an ended one. */
const startStatus = (env: Envelope, state: TripState): 'live' | 'archived' =>
  isImported(env) || state.endedAt !== undefined ? 'archived' : 'live'

async function ensureTrip(run: RunFn, env: Envelope, state: TripState): Promise<void> {
  await run(`MERGE (t:Trip {tripId:$tripId})`, { tripId: env.tripId })
  if (env.type === 'trip_start') {
    await run(
      `MATCH (t:Trip {tripId:$tripId})
       SET t.name = $name, t.startedAt = $startedAt, t.tz = $tz, t.status = $status`,
      {
        tripId: env.tripId,
        name: env.text ?? env.tripId,
        startedAt: env.createdAt,
        tz: env.tzOffsetMin,
        status: startStatus(env, state),
      },
    )
  } else if (env.type === 'trip_end') {
    await run(
      `MATCH (t:Trip {tripId:$tripId}) SET t.endedAt = $endedAt, t.status = 'archived'`,
      { tripId: env.tripId, endedAt: env.createdAt },
    )
  } else if (env.type === 'trip_summary') {
    await run(`MATCH (t:Trip {tripId:$tripId}) SET t.summary = $summary`, {
      tripId: env.tripId,
      summary: env.text ?? '',
    })
  }
}

function movedPointers(
  state: TripState,
  env: Envelope,
  t: number,
  geo: { lat: number; lon: number } | null,
): TripPointers {
  const seq = seqOf(env)
  const moved: TripPointers = {}
  if (
    state.lastEventT === undefined ||
    t > state.lastEventT ||
    (t === state.lastEventT && seq >= (state.lastEventSeq ?? ''))
  ) {
    moved.lastEventId = env.eventId
    moved.lastEventT = t
    moved.lastEventSeq = seq
  }
  if (
    geo &&
    (state.lastGeoEventT === undefined ||
      t > state.lastGeoEventT ||
      (t === state.lastGeoEventT && seq >= (state.lastGeoEventSeq ?? '')))
  ) {
    moved.lastGeoEventId = env.eventId
    moved.lastGeoEventT = t
    moved.lastGeoEventSeq = seq
    moved.lastGeoLat = geo.lat
    moved.lastGeoLon = geo.lon
  }
  if (state.firstEventT === undefined || isBefore(t, seq, state.firstEventT, state.firstEventSeq ?? '')) {
    moved.firstEventId = env.eventId
    moved.firstEventT = t
    moved.firstEventSeq = seq
  }
  return moved
}

function tripFieldsFrom(env: Envelope, state: TripState): Partial<TripState> {
  switch (env.type) {
    case 'trip_start':
      return {
        name: env.text ?? state.tripId,
        startedAt: env.createdAt,
        tz: env.tzOffsetMin,
        status: startStatus(env, state),
        // a replay skips the produce function, so the hold is rebuilt here
        ...(holdsPage(env) ? { publishWhileLive: false as const } : {}),
      }
    case 'trip_end':
      return { endedAt: env.createdAt, status: 'archived' }
    case 'trip_summary':
      return { summary: env.text ?? '' }
    default:
      return {}
  }
}
