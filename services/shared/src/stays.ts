import { geoOf } from './envelope.js'
import { collectRevisions, isRevision, reviseEnvelope, type EventRevision } from './revisions.js'
import type { Envelope } from './schema.js'

/**
 * Stays and deleted fixes. Flink computes a stay from every located event of a
 * trip between the stay's start and its end, and the stay keeps no list of
 * them. A stay is therefore removed when a deleted event that had coordinates
 * was captured inside its window, both ends included: its centre and duration
 * were computed with that event. The graph-writer applies the rule to the
 * graph, and the publishers and the MCP server apply it to what they show
 * before the graph has it.
 */

/** The span of a stay in epoch ms. */
export interface StayWindow {
  startT: number
  endT: number
}

/** Epoch ms of `meta.end`, the exact end Flink gives a stay. Undefined when absent or unreadable. */
export function stayEndOf(env: Envelope): number | undefined {
  const end = typeof env.meta.end === 'string' ? Date.parse(env.meta.end) : Number.NaN
  return Number.isNaN(end) ? undefined : end
}

/** A stay without an exact end is taken to last its `meta.durationMin`, which is rounded to the minute. */
export function stayWindowOf(env: Envelope): StayWindow {
  const startT = Date.parse(env.createdAt)
  const minutes = typeof env.meta.durationMin === 'number' ? env.meta.durationMin : 0
  return { startT, endT: stayEndOf(env) ?? startT + minutes * 60_000 }
}

/** Capture times of the deleted events that had coordinates, from their ledger rows. */
export function deletedFixTimes(revisions: ReadonlyMap<string, EventRevision>): number[] {
  return [...revisions.values()].flatMap(({ deleted, fixT }) =>
    deleted && typeof fixT === 'number' ? [fixT] : [],
  )
}

/**
 * The capture time of a deleted event that a reader still finds among the
 * fixes, or undefined when it was captured without coordinates. A ledger row
 * can leave that open (`EventRevision.captureT`). The event then came with the
 * coordinates it shows, because the graph-writer completes the event's `EV#`
 * row before an edit first changes its place. The time a reader sees may come
 * from an edit, so it counts only for an event the ledger has no row for.
 */
export function deletedFixTime(
  { fixT, captureT }: Pick<EventRevision, 'fixT' | 'captureT'>,
  fix: { t: number },
): number | undefined {
  if (fixT !== undefined) return fixT ?? undefined
  return captureT ?? fix.t
}

/** The same times, from envelopes that include both the events and their deletes, as the archive does. */
export function deletedFixTimesIn(all: Envelope[]): number[] {
  const revisions = collectRevisions(all)
  return all.flatMap((env) =>
    !isRevision(env) &&
    geoOf(env) !== null &&
    reviseEnvelope(env, revisions.get(env.eventId.toLowerCase())) === null
      ? [Date.parse(env.createdAt)]
      : [],
  )
}

/** Whether one of the times lies inside the window, both ends included. */
export const holdsDeletedFix = (window: StayWindow, fixTimes: readonly number[]): boolean =>
  fixTimes.some((t) => t >= window.startT && t <= window.endT)
