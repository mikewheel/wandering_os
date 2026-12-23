import { geoOf, isBotEvent, localDayOf, type Envelope } from '@wos/shared'
import { anchorNode } from './anchors.js'
import {
  appendNode,
  fileUnderDay,
  movedPointers,
  placeDay,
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
 * graph can commit them one at a time, so new fixes that follow each other at
 * the end of their trip are stored in one transaction. It holds the statements
 * writeEnvelope issues for each of them, in the same order, with those for the
 * trip's node and the place of a day issued once, and leaves the same graph
 * and the same ledger.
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
 * knows how far it came when a later one fails. A fix that is graphed already,
 * has an edit or a delete, or lies before the end of its trip ends the run, and
 * so does a deleted trip. writeEnvelope takes it from there.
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
      await storeRun(steps, state, ports)
      waiting.splice(0, steps.length)
      yield { count: steps.length, outcome: 'graphed' }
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

/** The fixes at the front that are new, unchanged, and each at the end of the trip once the one before is stored. */
function runAtFront(waiting: KnownFix[], state: TripState): RunStep[] {
  const steps: RunStep[] = []
  if (state.deletedAt !== undefined) return steps
  let last: TripPointers = state
  for (const { env, graphed, revised } of waiting) {
    const node = chainNodeOf(env)
    const moved = movedPointers(last, node)
    if (graphed || revised || moved.lastEventId === undefined) break
    steps.push({ env, node, last, moved })
    last = { ...last, ...moved }
  }
  return steps
}

/**
 * One transaction for the run, then its ledger writes. The pointers go before
 * the graphed marks: a fix marked graphed that the pointers do not know would
 * be lost to the chains.
 */
async function storeRun(steps: RunStep[], state: TripState, ports: WriterPorts): Promise<void> {
  const { tripId } = state
  await ports.graph.transaction(async (run) => {
    ensureTrip(run, steps[0]!.env, state)
    const days = new Set<string>()
    for (const { env, node, last } of steps) {
      const day = localDayOf(env.createdAt, env.tzOffsetMin, state.tz)
      includeEvent(run, tripId, env)
      fileUnderDay(run, tripId, env.eventId, day, env.tzOffsetMin ?? state.tz ?? null)
      appendNode(run, tripId, node, last)
      anchorNode(run, tripId, node)
      days.add(day)
    }
    for (const day of days) placeDay(run, tripId, day)
  })
  const moved: TripPointers = Object.assign({}, ...steps.map((step) => step.moved))
  await ports.ledger.updateTripState({ tripId, ...moved })
  await ports.ledger.incrementTripCount(tripId, labelForType('location'), steps.length)
  await Promise.all(steps.map(({ env }) => ports.ledger.markGraphed(env.eventId)))
}
