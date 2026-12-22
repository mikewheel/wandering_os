import type { Ev, TripData } from '../types'

/**
 * Owner changes the API has accepted and the public page may not show yet.
 *
 * The page renders `applyChanges(fetched, changes)`: the last data.json it
 * fetched, with the owner's accepted changes on top, so a change shows as soon
 * as the API answers `202`. Each later fetch settles the changes the public
 * file shows. A change the file has not shown within `OVERLAY_TTL_MS` expires,
 * and the page goes back to what the file says.
 *
 * The rules mirror how the publisher applies edits and deletes
 * (`reviseSnapshot` in services/publisher/src/revisions.ts).
 */

export type OwnerChange =
  /** An edit. `text` is what was sent; the publisher shows `''` as no text. */
  | { kind: 'text'; eventId: string; text: string; acceptedAt: number }
  | { kind: 'delete'; eventId: string; acceptedAt: number }
  /** A gap-fill note, shown at once with no coordinates. */
  | { kind: 'insert'; event: Ev; acceptedAt: number }

/** How long a change stays on the page while the public file does not show it. */
export const OVERLAY_TTL_MS = 180_000

/**
 * When the page fetches data.json again, in ms after the API accepted the
 * newest change. The live-publisher rebuilds a trip's page as soon as an edit
 * or a delete arrives, and CloudFront keeps data.json for up to 30 s. An
 * inserted note can also wait out the publisher's 45-second debounce and its
 * one-minute schedule. The last fetch comes at `OVERLAY_TTL_MS`, so it settles
 * or expires every change.
 */
export const REFETCH_DELAYS_MS: readonly number[] = [
  5_000, 12_000, 25_000, 40_000, 60_000, 90_000, 120_000, 150_000, OVERLAY_TTL_MS,
]

/** The id of the event a change is about. */
export const changeTarget = (change: OwnerChange): string =>
  change.kind === 'insert' ? change.event.id : change.eventId

/**
 * Adds an accepted change. It replaces an older change of the same kind for
 * the same event, and a delete replaces every change for its event.
 */
export function recordChange(changes: readonly OwnerChange[], change: OwnerChange): OwnerChange[] {
  const target = changeTarget(change)
  const kept = changes.filter(
    (old) => changeTarget(old) !== target || (change.kind !== 'delete' && old.kind !== change.kind),
  )
  return [...kept, change]
}

/** The fetched data with the changes applied, in the order they were accepted. */
export function applyChanges(data: TripData, changes: readonly OwnerChange[]): TripData {
  if (changes.length === 0) return data
  let events = data.events
  let name = data.trip.name
  let counted = 0
  let summaryChanged = false

  for (const change of changes) {
    if (change.kind === 'insert') {
      if (events.some((e) => e.id === change.event.id)) continue
      const t = Date.parse(change.event.t)
      const at = events.findIndex((e) => Date.parse(e.t) > t)
      events = at === -1 ? [...events, change.event] : [...events.slice(0, at), change.event, ...events.slice(at)]
      counted += 1
      continue
    }
    const target = events.find((e) => e.id === change.eventId)
    if (!target) continue
    if (change.kind === 'delete') {
      events = events.filter((e) => e !== target)
      counted -= 1
    } else {
      // The publisher keeps the old name when a rename is blank.
      if (target.type === 'trip_start' && change.text.trim() === '') continue
      const revised = { ...target, text: change.text === '' ? null : change.text }
      events = events.map((e) => (e === target ? revised : e))
      if (target.type === 'trip_start') name = change.text
    }
    if (target.type === 'trip_summary') summaryChanged = true
  }

  if (events === data.events) return data
  const summary = summaryChanged
    ? (events.find((e) => e.type === 'trip_summary')?.text ?? null)
    : data.trip.summary
  const trip =
    name === data.trip.name && summary === data.trip.summary && counted === 0
      ? data.trip
      : {
          ...data.trip,
          name,
          summary,
          stats: { ...data.trip.stats, events: data.trip.stats.events + counted },
        }
  return { ...data, trip, events }
}

export interface Settlement {
  /** Changes the public file does not show yet. They stay on the page. */
  pending: OwnerChange[]
  /** Changes the public file shows. */
  settled: OwnerChange[]
  /** Changes the public file has not shown within `OVERLAY_TTL_MS`. They leave the page. */
  expired: OwnerChange[]
}

/**
 * Sorts the changes by what the fetched file shows. `fetched` is null when the
 * fetch failed: then no change settles, and old ones still expire.
 */
export function settle(changes: readonly OwnerChange[], fetched: TripData | null, now: number): Settlement {
  const result: Settlement = { pending: [], settled: [], expired: [] }
  for (const change of changes) {
    if (fetched && shows(fetched, change, changes)) result.settled.push(change)
    else if (now - change.acceptedAt >= OVERLAY_TTL_MS) result.expired.push(change)
    else result.pending.push(change)
  }
  return result
}

function shows(fetched: TripData, change: OwnerChange, changes: readonly OwnerChange[]): boolean {
  if (change.kind === 'insert') return fetched.events.some((e) => e.id === change.event.id)
  const target = fetched.events.find((e) => e.id === change.eventId)
  if (change.kind === 'delete') return target === undefined
  // An edit of an event that has left the page has nothing left to show,
  // unless the event is a note still waiting to be inserted.
  if (!target) return !changes.some((c) => c.kind === 'insert' && c.event.id === change.eventId)
  if (target.type === 'trip_start') return fetched.trip.name === change.text
  return (target.text ?? '') === change.text
}

const ACCEPTED_STATUS: Record<OwnerChange['kind'], string> = {
  text: 'Saved. The public page updates within a minute.',
  delete: 'Deleted. The public page updates within a minute.',
  insert: 'Inserted. The public page updates within a few minutes.',
}

/** What the status line says once the public file shows every change. */
export const UP_TO_DATE_STATUS = 'The public page is up to date.'

/** What the status line says when the API accepts a change. */
export const acceptedStatus = (change: OwnerChange): string => ACCEPTED_STATUS[change.kind]

/**
 * What the status line says after a fetch, or null to leave it as it is.
 * `checked` is false when the fetch failed.
 */
export function catchUpStatus(result: Settlement, checked: boolean): string | null {
  const count = result.expired.length
  if (count > 0) {
    const changes = `${count} ${count === 1 ? 'change' : 'changes'}`
    const lead = checked
      ? `The public page does not show ${changes} yet.`
      : `The public page could not be checked for ${changes}.`
    return `${lead} Reload to check, or Re-publish from the gear menu.`
  }
  if (result.settled.length > 0 && result.pending.length === 0) return UP_TO_DATE_STATUS
  return null
}
