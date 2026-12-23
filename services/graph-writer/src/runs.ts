import { geoOf, isBotEvent, localDayOf, type Envelope } from '@wos/shared'
import { anchorNode } from './anchors.js'
import {
  appendNode,
  fileUnderDay,
  findNeighbors,
  liesBetween,
  movedPointers,
  placeDay,
  spliceNodes,
  takeFirst,
  type ChainNode,
  type TripPointers,
} from './chains.js'
import { labelForType } from './labels.js'
import {
  chainNodeOf,
  ensureTrip,
  includeEvent,
  writeEnvelope,
  type TripState,
  type WriteOutcome,
  type WriterPorts,
} from './writer.js'

/**
 * Runs of location fixes. On a drive the app sends fixes faster than a distant
 * graph can commit them one at a time, and after a stretch without signal it
 * sends hundreds at once. New fixes that follow each other in a batch are
 * therefore stored in one transaction in two cases:
 *
 * - at the end of their trip, each at or after the one before it
 * - late, all of them in one gap, between the same two events of the trip
 *
 * The transaction holds the statements writeEnvelope issues for each fix, with
 * those for the trip's node, the place of a day and the ends of the gap issued
 * once, and leaves the same graph and the same ledger.
 */

/** Whether a fix can share a transaction with others: it has a trip and coordinates, and asks the bot nothing. */
export const canJoinRun = (env: Envelope): boolean =>
  (env.type === 'location' || env.type === 'location_stream') &&
  env.tripId !== null &&
  geoOf(env) !== null &&
  !isBotEvent(env)

/** The next `count` fixes are handled: as one run when there are several. */
export interface HandledFixes {
  count: number
  outcome: WriteOutcome
}

/** A fix with what the ledger says about it. */
interface KnownFix {
  env: Envelope
  graphed: boolean
  /** it has an edit or a delete */
  revised: boolean
}

/** A fix in a run: the ends of the trip's chains before it, and the ones it moves. */
interface RunStep {
  env: Envelope
  node: ChainNode
  last: TripPointers
  moved: TripPointers
}

/**
 * Write fixes that can join runs, all of one trip and each there once, in the
 * order given. Yields as soon as a run is stored and marked, so that the caller
 * knows how far it came when a later one fails. A run ends before a fix that is
 * graphed already, has an edit or a delete, or belongs elsewhere in the trip. A
 * late fix that turns out to be alone in its gap is a run of one.
 *
 * writeEnvelope takes a fix that has an edit or a delete, one with no fix behind
 * it that could join, and those of a deleted trip.
 */
export async function* writeFixes(
  fixes: Envelope[],
  ports: WriterPorts,
): AsyncGenerator<HandledFixes> {
  const waiting = await Promise.all(fixes.map((env) => lookUp(env, ports)))
  while (waiting.length > 0) {
    const { env, graphed } = waiting[0]!
    if (graphed) {
      waiting.shift()
      yield { count: 1, outcome: 'duplicate' }
      continue
    }
    const state = (await ports.ledger.getTripState(env.tripId!)) ?? { tripId: env.tripId! }
    const steps = runAtFront(waiting, state)
    if (steps.length > 1) {
      const count = await storeRun(steps, state, ports)
      waiting.splice(0, count)
      yield { count, outcome: 'graphed' }
    } else {
      const outcome = await writeEnvelope(env, ports)
      waiting.shift()
      yield { count: 1, outcome }
    }
  }
}

async function lookUp(env: Envelope, ports: WriterPorts): Promise<KnownFix> {
  const [graphed, revision] = await Promise.all([
    ports.ledger.hasGraphed(env.eventId),
    ports.revisions.get(env.tripId, env.eventId),
  ])
  return { env, graphed, revised: revision !== undefined }
}

/** Whether the fix lies before the trip's last event, or is that event, sent again. */
const isLate = ({ moved }: RunStep): boolean => moved.lastEventId === undefined

/** The pointers that the fixes move, taken together. */
const movedBy = (steps: RunStep[]): TripPointers =>
  Object.assign({}, ...steps.map(({ moved }) => moved)) as TripPointers

/**
 * The new and unchanged fixes at the front that can share a transaction: each
 * at the end of the trip once the one before it is stored, or all of them late.
 */
function runAtFront(waiting: KnownFix[], state: TripState): RunStep[] {
  const steps: RunStep[] = []
  if (state.deletedAt !== undefined) return steps
  let last: TripPointers = state
  for (const { env, graphed, revised } of waiting) {
    const node = chainNodeOf(env)
    const step = { env, node, last, moved: movedPointers(last, node) }
    if (graphed || revised || isLate(step) !== isLate(steps[0] ?? step)) break
    steps.push(step)
    last = { ...last, ...step.moved }
  }
  return steps
}

/**
 * One transaction for the run, then its ledger writes. The pointers go before
 * the graphed marks: a fix marked graphed that the pointers do not know would
 * be lost to the chains.
 *
 * Only the graph knows which gap the first late fix lies in, so the transaction
 * reads it and stops before the first fix outside it. Returns the number of
 * fixes stored, at least one.
 */
async function storeRun(steps: RunStep[], state: TripState, ports: WriterPorts): Promise<number> {
  const { tripId } = state
  const first = steps[0]!
  const stored = await ports.graph.transaction(async (run) => {
    const gap = isLate(first) ? await findNeighbors(run, tripId, first.node) : undefined
    ensureTrip(run, first.env, state)
    const fixes: RunStep[] = []
    const days = new Set<string>()
    // In the order of arrival: a day keeps the offset of the first event filed under it.
    for (const step of steps) {
      const { env, node, last } = step
      if (gap && !liesBetween(node, gap)) break
      const day = localDayOf(env.createdAt, env.tzOffsetMin, state.tz)
      includeEvent(run, tripId, env)
      fileUnderDay(run, tripId, env.eventId, day, env.tzOffsetMin ?? state.tz ?? null)
      if (!gap) appendNode(run, tripId, node, last)
      anchorNode(run, tripId, node)
      fixes.push(step)
      days.add(day)
    }
    if (gap) {
      spliceNodes(run, fixes.map(({ node }) => node), gap)
      const { firstEventId } = movedBy(fixes)
      if (firstEventId !== undefined) takeFirst(run, tripId, firstEventId)
    }
    for (const day of days) placeDay(run, tripId, day)
    return fixes
  })
  await ports.ledger.updateTripState({ tripId, ...movedBy(stored) })
  await ports.ledger.incrementTripCount(tripId, labelForType('location'), stored.length)
  await Promise.all(stored.map(({ env }) => ports.ledger.markGraphed(env.eventId)))
  return stored.length
}
