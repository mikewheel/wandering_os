import type { Ev } from '../types'

/**
 * Live poll bookkeeping (PRD §9.3). data.json is regenerated wholesale by the
 * live-publisher, so each poll replaces the event list; these helpers keep the
 * brush anchored to the same *event* (by id) across replacement — appends,
 * owner-mode splices and reorders included.
 */

/**
 * Where the currently-active event landed in the new list. When it is gone,
 * where the next event that is still there landed, or null if none is.
 */
export function mappedActiveIndex(
  oldEvents: readonly Ev[],
  newEvents: readonly Ev[],
  activeIndex: number,
): number | null {
  const indexes = new Map(newEvents.map((e, i) => [e.id, i]))
  const next = oldEvents.slice(activeIndex).find((e) => indexes.has(e.id))
  return next === undefined ? null : indexes.get(next.id)!
}

/** How many events in the new list are unseen — the "n new" count. */
export function appendedCount(oldEvents: readonly Ev[], newEvents: readonly Ev[]): number {
  const known = new Set(oldEvents.map((e) => e.id))
  let n = 0
  for (const e of newEvents) if (!known.has(e.id)) n++
  return n
}
