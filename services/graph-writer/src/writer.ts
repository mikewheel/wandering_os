import {
  canMove,
  deletedFixTimes,
  geoOf,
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
  type Capture,
  type Envelope,
  type EventRevision,
  type GraphClient,
  type Logger,
  type RevisionStore,
  type RunFn,
} from '@wos/shared'
import { anchorNode } from './anchors.js'
import {
  appendNode,
  findNeighbors,
  isAtEnd,
  movedPointers,
  spliceNodes,
  takeFirst,
  wireDay,
  type ChainNode,
  type TripPointers,
} from './chains.js'
import { labelForType, labelsFor, nodePropsFor } from './labels.js'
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

/** Everything a delete or a move recomputes from the graph. */
export interface RecomputedTrip extends TripPointers {
  summary?: string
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

/** The event as the trip's chains see it. */
export const chainNodeOf = (env: Envelope): ChainNode => ({
  eventId: env.eventId,
  t: Date.parse(env.createdAt),
  seq: env.seq ?? '',
  geo: geoOf(env),
})

/**
 * Write one envelope into the graph (PRD §6.2): append fast path when the
 * event becomes the last one of the trip's temporal spine, splice otherwise.
 * Everything runs in one transaction (aura) / one sequential unit
 * (neptune); per-trip ordering is guaranteed by the partition key. Only the
 * splice waits for an answer inside it, so a write takes three round trips to
 * the graph with BEGIN and COMMIT, and a splice four.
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

  const own = await ports.revisions.get(original.tripId, original.eventId)
  const revision = withQuestionDelete(own, await questionRevision(original, ports))
  const env = reviseEnvelope(original, revision)
  if (env === null) {
    // It arrived after its delete, so the stays around it are removed now.
    if (geoOf(original)) await removeStaysAroundDeleted(original, ports)
    else if (own?.deleted && own.fixT === undefined) {
      await ports.revisions.recordDeletedFix(original.tripId, original.eventId, null)
    }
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

  if (!env.tripId) {
    // Untripped events exist as standalone nodes — no spines to maintain.
    await ports.graph.transaction(async (run) => {
      mergeEventNode(run, env)
      linkReply(run, env)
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
  const node = chainNodeOf(env)
  const moved = movedPointers(state, node)
  const fastPath = isAtEnd(node, moved)

  await ports.graph.transaction(async (run) => {
    // Splice needs its temporal neighbors BEFORE the new node exists (§6.2).
    const neighbors = isStay || fastPath ? undefined : await findNeighbors(run, tripId, node)

    ensureTrip(run, env, state)
    includeEvent(run, tripId, env)
    wireDay(run, tripId, env.eventId, day, env.tzOffsetMin ?? state.tz ?? null)

    if (isStay) {
      // Stays span the track — INCLUDES/ON only (§6.2). No chains, no pointers.
      return
    }

    if (neighbors) spliceNodes(run, [node], neighbors)
    else appendNode(run, node, state)
    // FIRST follows the ledger's first event (§6.2). On the fast path that is
    // the next event of a trip without pointers. After `just replay --reset`
    // the graph can still have a FIRST to an earlier one.
    if (moved.firstEventId !== undefined) takeFirst(run, tripId, env.eventId)

    // AT anchoring (§6.1): non-Geo events anchor to the nearest-in-time Geo
    // within 15 min; a new Geo steals anchors it is strictly closer for
    // (deterministic tie-break keeps insertion order irrelevant).
    anchorNode(run, tripId, node)
    linkReply(run, env)
  })

  if (!isStay) {
    // Pointer/meta writes stay on the events-topic path only, which is
    // single-writer per trip (partition ordering); stays ride the derived
    // topic concurrently and must not read-modify-write this state.
    await ports.ledger.updateTripState({
      tripId,
      ...moved,
      ...tripFieldsFrom(env, state),
    })
  }
  // A stay rides another topic, so its trip can be deleted while it is stored.
  if (isStay && (await ports.ledger.getTripState(tripId))?.deletedAt !== undefined) {
    return dropStayOfDeletedTrip(env, tripId, ports)
  }
  await ports.ledger.incrementTripCount(tripId, labelForType(env.type))
  // Counted first, so the count stays right when a delete removes the stay in between.
  if (isStay && (await liesOverDeletedFix(env, ports))) return dropStay(env, ports)
  if ((await questionRevision(env, ports))?.deleted) return dropReply(env, ports)
  await finish(original, ports)
  return 'graphed'
}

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
function linkReply(run: RunFn, env: Envelope): void {
  if (env.type !== 'bot_reply' || typeof env.meta.replyTo !== 'string') return
  void run(
    `MATCH (r:Event {eventId:$replyId}) MATCH (q:Event {eventId:$questionId})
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

function mergeEventNode(run: RunFn, env: Envelope): void {
  // Labels can't be parameterized — they come from the §3.3 whitelist only.
  void run(`MERGE (e:Event {eventId:$eventId}) SET e:${labelsFor(env).join(':')} SET e += $props`, {
    eventId: env.eventId,
    props: nodePropsFor(env),
  })
}

/** The event's node, as one of its trip's. */
export function includeEvent(run: RunFn, tripId: string, env: Envelope): void {
  mergeEventNode(run, env)
  void run(
    `MATCH (t:Trip {tripId:$tripId}) MATCH (e:Event {eventId:$eventId})
     MERGE (t)-[:INCLUDES]->(e)`,
    { tripId, eventId: env.eventId },
  )
}

/** An imported trip is already over, and a late trip_start must not reopen an ended one. */
const startStatus = (env: Envelope, state: TripState): 'live' | 'archived' =>
  isImported(env) || state.endedAt !== undefined ? 'archived' : 'live'

/** The trip's node, with what a start, end or summary says about the trip. */
export function ensureTrip(run: RunFn, env: Envelope, state: TripState): void {
  void run(`MERGE (t:Trip {tripId:$tripId})`, { tripId: env.tripId })
  if (env.type === 'trip_start') {
    void run(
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
    void run(
      `MATCH (t:Trip {tripId:$tripId}) SET t.endedAt = $endedAt, t.status = 'archived'`,
      { tripId: env.tripId, endedAt: env.createdAt },
    )
  } else if (env.type === 'trip_summary') {
    void run(`MATCH (t:Trip {tripId:$tripId}) SET t.summary = $summary`, {
      tripId: env.tripId,
      summary: env.text ?? '',
    })
  }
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
