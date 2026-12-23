import type { Ev, TripData } from '../types'
import { samePlace, type LonLat } from './place'

/**
 * Owner changes the API has accepted and the public page may not show yet.
 *
 * The page renders `applyChanges(fetched, changes)`: the last data.json it
 * fetched, with the owner's accepted changes on top, so a change shows as soon
 * as the API answers `202`. Each later fetch settles the changes the public
 * file shows. A change the file has not shown within `OVERLAY_TTL_MS` expires,
 * and the page goes back to what the file says.
 *
 * Text edits and deletes follow the publisher's rules (`reviseSnapshot` in
 * services/publisher/src/revisions.ts), which delete the bot's reply to a
 * deleted question too. A new time or place reaches the file through the
 * graph, which lists events in time order, and the publisher passes the place
 * through the privacy-zone scrub. An event whose place was removed takes the
 * route's point nearest its time, which the file marks with `coordsFrom`. One
 * Save in the edit dialog can record a text, a time and a place change for
 * one event, with the same `acceptedAt`.
 */

export type OwnerChange =
  /** An edit. `text` is what was sent; the publisher shows `''` as no text. */
  | { kind: 'text'; eventId: string; text: string; acceptedAt: number }
  /** A new time, an ISO-8601 instant. The event moves to its place in time order. */
  | { kind: 'time'; eventId: string; t: string; acceptedAt: number }
  /**
   * A new place, or null to remove the event's own place. `from` is where the
   * public file showed the event when the change was saved. `superseded`
   * holds the places of the changes it replaced before the file showed them,
   * oldest first; `recordChange` sets it.
   */
  | {
      kind: 'place'
      eventId: string
      coords: LonLat | null
      from: LonLat | null
      superseded?: readonly (LonLat | null)[]
      acceptedAt: number
    }
  /** A delete. The bot's reply to the event leaves the page with it. */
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
 * the same event, and a delete replaces every change for its event. A place
 * change that replaces one the public file does not show yet keeps that one's
 * `from`, the place the file may still show, and adds that one's place to
 * `superseded`, as the file may show it next.
 */
export function recordChange(changes: readonly OwnerChange[], change: OwnerChange): OwnerChange[] {
  const target = changeTarget(change)
  const kept = changes.filter(
    (old) => changeTarget(old) !== target || (change.kind !== 'delete' && old.kind !== change.kind),
  )
  if (change.kind !== 'place') return [...kept, change]
  const older = changes.find((old) => old.kind === 'place' && old.eventId === change.eventId)
  if (older?.kind !== 'place') return [...kept, change]
  return [...kept, { ...change, from: older.from, superseded: [...(older.superseded ?? []), older.coords] }]
}

/**
 * Whether a delete of `eventId` takes this event off the page: the event
 * itself, and a `bot_reply` to it. The reply is matched as `questionOf` in
 * services/shared/src/revisions.ts does.
 */
const leavesWith = (event: Ev, eventId: string): boolean =>
  event.id === eventId || (event.type === 'bot_reply' && event.replyTo?.toLowerCase() === eventId.toLowerCase())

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
    if (change.kind === 'delete') {
      const hidden = events.filter((e) => leavesWith(e, change.eventId))
      if (hidden.length === 0) continue
      events = events.filter((e) => !hidden.includes(e))
      counted -= hidden.length
      if (hidden.some((e) => e.type === 'trip_summary')) summaryChanged = true
      continue
    }
    const target = events.find((e) => e.id === change.eventId)
    if (!target) continue
    if (change.kind === 'time') {
      const revised = { ...target, t: change.t }
      // A stable sort: events that share the new time keep the order they had.
      events = events
        .map((e) => (e === target ? revised : e))
        .sort((a, b) => Date.parse(a.t) - Date.parse(b.t))
    } else if (change.kind === 'place') {
      // The event no longer sits where the route put it, so the mark goes.
      const revised = { ...target, coords: change.coords, coordsFrom: undefined }
      events = events.map((e) => (e === target ? revised : e))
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
  /**
   * Settled place changes that the public file shows at a place other than
   * the one picked: a privacy zone published its decoy, or no place.
   */
  elsewhere: OwnerChange[]
  /**
   * Place changes for which the public file still shows an earlier place
   * once `OVERLAY_TTL_MS` is up. They leave the page. The change may not
   * have reached the file, or it reached it and the place stayed: a privacy
   * zone can publish a pick as the place the event showed before, and a file
   * from before `coordsFrom` does not say that the route lends a place.
   */
  unmoved: OwnerChange[]
}

/**
 * Sorts the changes by what the fetched file shows. `fetched` is null when the
 * fetch failed: then no change settles, and old ones still expire.
 */
export function settle(changes: readonly OwnerChange[], fetched: TripData | null, now: number): Settlement {
  const result: Settlement = { pending: [], settled: [], expired: [], elsewhere: [], unmoved: [] }
  for (const change of changes) {
    const ending = now - change.acceptedAt >= OVERLAY_TTL_MS
    const shown = fetched ? shows(fetched, change, changes) : 'not yet'
    if (shown === 'yes') {
      result.settled.push(change)
    } else if (shown === 'elsewhere' && (ending || !replacedPlaces(change))) {
      // A place other than the pick and the earlier ones is a privacy zone's
      // work, or for a removed place the route's, in a file from before
      // `coordsFrom`. After a correction it can also stand for the replaced
      // pick, so it counts once the overlay ends.
      result.settled.push(change)
      if (change.kind === 'place' && change.coords !== null) result.elsewhere.push(change)
    } else if (!ending) {
      result.pending.push(change)
    } else if (shown === 'earlier') {
      result.unmoved.push(change)
    } else {
      result.expired.push(change)
    }
  }
  return result
}

const replacedPlaces = (change: OwnerChange): boolean => change.kind === 'place' && (change.superseded?.length ?? 0) > 0

/**
 * What the fetched file shows of a change: the change itself, or not yet.
 * A place that the file marks as the route's (`coordsFrom`) shows a removal,
 * and says that a pick has not arrived. For any other place the file can also
 * show the event at an earlier place or elsewhere. The earlier place is
 * `from`, or for a pick also a pick the change replaced. A removal is not yet
 * shown while the file shows a pick it replaced: that pick is the event's own
 * place, which the removal takes away.
 */
function shows(
  fetched: TripData,
  change: OwnerChange,
  changes: readonly OwnerChange[],
): 'yes' | 'not yet' | 'earlier' | 'elsewhere' {
  const yes = (shown: boolean) => (shown ? 'yes' : 'not yet')
  if (change.kind === 'insert') return yes(fetched.events.some((e) => e.id === change.event.id))
  if (change.kind === 'delete') return yes(!fetched.events.some((e) => leavesWith(e, change.eventId)))
  const target = fetched.events.find((e) => e.id === change.eventId)
  // An edit of an event that has left the page has nothing left to show,
  // unless the event is a note still waiting to be inserted.
  if (!target) return yes(!changes.some((c) => c.kind === 'insert' && c.event.id === change.eventId))
  if (change.kind === 'time') return yes(Date.parse(target.t) === Date.parse(change.t))
  if (change.kind === 'place') {
    if (target.coordsFrom === 'route') return yes(change.coords === null)
    if (samePlace(target.coords, change.coords)) return 'yes'
    if (samePlace(target.coords, change.from)) return 'earlier'
    if (!(change.superseded ?? []).some((place) => samePlace(target.coords, place))) return 'elsewhere'
    return change.coords === null ? 'not yet' : 'earlier'
  }
  if (target.type === 'trip_start') return yes(fetched.trip.name === change.text)
  return yes((target.text ?? '') === change.text)
}

const ACCEPTED_STATUS: Record<OwnerChange['kind'], string> = {
  text: 'Saved. The public page updates within a minute.',
  time: 'Saved. The public page updates within a minute.',
  place: 'Saved. The public page updates within a minute.',
  delete: 'Deleted. The public page updates within a minute.',
  insert: 'Inserted. The public page updates within a few minutes.',
}

/** What the status line says once the public file shows every change. */
export const UP_TO_DATE_STATUS = 'The public page is up to date.'

/** What the status line says when the public file shows a picked place somewhere else. */
export const PRIVACY_ZONE_STATUS = 'A privacy zone covers that spot, so the public page shows a different place.'

/** What the status line says when the public file still shows an earlier place for a pick once the overlay ends. */
export const PLACE_NOT_SHOWN_STATUS =
  'The public page does not show the new place. A privacy zone may cover it; if not, Re-publish from the gear menu.'

/**
 * What the status line says when the public file still shows the place an
 * event had before Remove place once the overlay ends, without marking it as
 * the route's: the removal has not reached the file, or the file is from
 * before `coordsFrom` and may show the place the route lends the event.
 */
export const ROUTE_PLACE_STATUS =
  'The public page still shows a place for the event. An event without a place of its own sits on the route ' +
  'at the point nearest its time; if this one had its own place, Re-publish from the gear menu.'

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
  const unmoved = result.unmoved[0]
  if (unmoved?.kind === 'place') return unmoved.coords === null ? ROUTE_PLACE_STATUS : PLACE_NOT_SHOWN_STATUS
  // Said as soon as the place settles, as the change then leaves the overlay.
  if (result.elsewhere.length > 0) return PRIVACY_ZONE_STATUS
  if (result.settled.length > 0 && result.pending.length === 0) return UP_TO_DATE_STATUS
  return null
}
