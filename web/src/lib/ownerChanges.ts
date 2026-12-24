import type { Ev, TripData } from '../types'
import type { EditFields } from './owner'
import { samePlace, type LonLat } from './place'

/**
 * Owner changes the API has accepted and the public page may not show yet.
 *
 * The page renders `applyChanges(fetched, changes)`: the last data.json it
 * fetched, with the owner's accepted changes on top, so a change shows as soon
 * as the API answers `202`. Each later fetch settles the changes the public
 * file shows. A change the file has not shown within `OVERLAY_TTL_MS` leaves
 * the page, which goes back to what the file says. When the file then shows
 * another text, time or place than it did when the change was sent, a newer
 * edit made on the phone replaced the change, and it is done. The rest have
 * expired: the page counts them until a later file shows them.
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

/** A new value for a field of an event. */
interface Revision<T> {
  eventId: string
  /** What the public file showed when the change was sent. */
  from: T
  /** The values of the changes it replaced before the file showed them, oldest first. `recordChange` sets it. */
  superseded?: readonly T[]
  acceptedAt: number
}

export type OwnerChange =
  /** An edit. `text` is what was sent; the publisher shows `''` as no text. */
  | ({ kind: 'text'; text: string } & Revision<string>)
  /** A new time, an ISO-8601 instant. The event moves to its place in time order. */
  | ({ kind: 'time'; t: string } & Revision<string>)
  /** A new place, or null to remove the event's own place. `lent` says that the route had lent the event `from`. */
  | ({ kind: 'place'; coords: LonLat | null; lent?: boolean } & Revision<LonLat | null>)
  /** A delete. The bot's reply to the event leaves the page with it. */
  | { kind: 'delete'; eventId: string; acceptedAt: number }
  /** A gap-fill note, shown at once with no coordinates. */
  | { kind: 'insert'; event: Ev; acceptedAt: number }

/** How long a change stays on the page while the public file does not show it. */
export const OVERLAY_TTL_MS = 180_000

/**
 * When the page fetches data.json again, in ms after the API accepted the
 * newest change or a Re-publish from the gear, or after the answer to a change
 * was lost. After a lost answer the homepage fetches its atlas at these times
 * too. The live-publisher rebuilds a trip's page as soon as an edit or a delete
 * arrives, and CloudFront keeps data.json for up to 30 s. An inserted note can
 * also wait out the publisher's 45-second debounce and its one-minute schedule.
 * The last fetch comes at `OVERLAY_TTL_MS`, so it settles or expires every
 * change to a trip.
 */
export const REFETCH_DELAYS_MS: readonly number[] = [
  5_000, 12_000, 25_000, 40_000, 60_000, 90_000, 120_000, 150_000, OVERLAY_TTL_MS,
]

/** The id of the event a change is about. */
export const changeTarget = (change: OwnerChange): string =>
  change.kind === 'insert' ? change.event.id : change.eventId

/** Whether a change takes the place of an older one: one of the same kind to the same event, or any by a delete. */
export const replaces = (change: OwnerChange, older: OwnerChange): boolean =>
  changeTarget(older) === changeTarget(change) && (change.kind === 'delete' || older.kind === change.kind)

/**
 * Adds an accepted change to the ones that wait, without those it replaces.
 * `left` holds the changes that have left the page unshown. A text, time or
 * place that replaces one the public file has not shown keeps that one's
 * `from`, which the file may still show, and adds its value to `superseded`,
 * as the file may show it next.
 */
export function recordChange(
  changes: readonly OwnerChange[],
  change: OwnerChange,
  left: readonly OwnerChange[] = [],
): OwnerChange[] {
  const older = [...left, ...changes].find((old) => old.kind === change.kind && replaces(change, old))
  return [...changes.filter((old) => !replaces(change, old)), older ? takeOver(change, older) : change]
}

function takeOver(change: OwnerChange, older: OwnerChange): OwnerChange {
  if (change.kind === 'text' && older.kind === 'text') {
    return { ...change, from: older.from, superseded: [...(older.superseded ?? []), older.text] }
  }
  if (change.kind === 'time' && older.kind === 'time') {
    return { ...change, from: older.from, superseded: [...(older.superseded ?? []), older.t] }
  }
  if (change.kind === 'place' && older.kind === 'place') {
    return { ...change, from: older.from, lent: older.lent, superseded: [...(older.superseded ?? []), older.coords] }
  }
  return change
}

/** Whether the event is a bot reply to `eventId`, matched as `questionOf` in services/shared/src/revisions.ts does. */
export const repliesTo = (event: Pick<Ev, 'type' | 'replyTo'>, eventId: string): boolean =>
  event.type === 'bot_reply' && event.replyTo?.toLowerCase() === eventId.toLowerCase()

/** Whether a delete of `eventId` takes this event off a page: the event itself, and the bot's reply to it. */
export const leavesWith = (event: Pick<Ev, 'id' | 'type' | 'replyTo'>, eventId: string): boolean =>
  event.id === eventId || repliesTo(event, eventId)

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
  /** Changes the public file shows, and those that a newer edit made elsewhere replaced. */
  settled: OwnerChange[]
  /** Changes the public file has not shown within `OVERLAY_TTL_MS`. They leave the page. */
  expired: OwnerChange[]
  /**
   * Settled place changes that the public file shows at a place other than
   * the one picked: a privacy zone published its decoy, or no place, or a
   * newer edit moved the event.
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
    if (shown === 'yes' || (shown === 'replaced' && ending)) {
      result.settled.push(change)
    } else if (shown === 'elsewhere' && (ending || !replacedPlaces(change))) {
      // A place other than the pick and the earlier ones is a privacy zone's
      // work or a newer edit's, or for a removed place the route's, in a file
      // from before `coordsFrom`. After a correction it can also stand for the
      // replaced pick, so it counts once the overlay ends.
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

/** Whether the page shows an event, whose text is `text` there, with every field of an edit. */
export function showsEdit(event: Ev, text: string, sent: EditFields): boolean {
  if (sent.text !== null && sent.text !== text) return false
  if (sent.t !== undefined && Date.parse(sent.t) !== Date.parse(event.t)) return false
  if (sent.place === undefined) return true
  const own = event.coordsFrom === 'route' ? null : event.coords
  return samePlace(sent.place, own)
}

/**
 * What a file shows of a new text or time: the new value, an earlier one
 * (not yet), or a third one, which a newer edit made elsewhere gave the
 * event. The file can also show an older edit from elsewhere first, so a
 * third value ends a change only once the overlay does. `shown` tells
 * whether the file shows a value.
 */
export function valueShown(
  value: string,
  { from, superseded = [] }: Pick<Revision<string>, 'from' | 'superseded'>,
  shown: (value: string) => boolean,
): 'yes' | 'not yet' | 'replaced' {
  if (shown(value)) return 'yes'
  return [from, ...superseded].some(shown) ? 'not yet' : 'replaced'
}

/**
 * What the fetched file shows of a change: the change itself, not yet, or a
 * newer edit in its place. A place that the file marks as the route's
 * (`coordsFrom`) shows a removal, and says that a pick has not arrived or,
 * for an event that had a place of its own, that a newer edit removed it. For
 * any other place the file can also show the event at an earlier place or
 * elsewhere. The earlier place is `from`, or for a pick also a pick the change
 * replaced. A removal is not yet shown while the file shows a pick it
 * replaced: that pick is the event's own place, which the removal takes away.
 */
function shows(
  fetched: TripData,
  change: OwnerChange,
  changes: readonly OwnerChange[],
): 'yes' | 'not yet' | 'replaced' | 'earlier' | 'elsewhere' {
  const yes = (shown: boolean) => (shown ? 'yes' : 'not yet')
  if (change.kind === 'insert') return yes(fetched.events.some((e) => e.id === change.event.id))
  if (change.kind === 'delete') return yes(!fetched.events.some((e) => leavesWith(e, change.eventId)))
  const target = fetched.events.find((e) => e.id === change.eventId)
  // An edit of an event that has left the page has nothing left to show,
  // unless the event is a note still waiting to be inserted.
  if (!target) return yes(!changes.some((c) => c.kind === 'insert' && c.event.id === change.eventId))
  if (change.kind === 'time') return valueShown(change.t, change, (t) => Date.parse(t) === Date.parse(target.t))
  if (change.kind === 'place') {
    const superseded = change.superseded ?? []
    if (target.coordsFrom === 'route') {
      if (change.coords === null) return 'yes'
      const hadNone = change.lent || change.from === null || superseded.includes(null)
      return hadNone ? 'not yet' : 'replaced'
    }
    if (samePlace(target.coords, change.coords)) return 'yes'
    if (samePlace(target.coords, change.from)) return 'earlier'
    if (!superseded.some((place) => samePlace(target.coords, place))) return 'elsewhere'
    return change.coords === null ? 'not yet' : 'earlier'
  }
  const text = target.type === 'trip_start' ? fetched.trip.name : (target.text ?? '')
  return valueShown(change.text, change, (value) => value === text)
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
export const ELSEWHERE_STATUS =
  'The public page shows a different place. A privacy zone may cover the one you picked, or a newer edit replaced it.'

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
 * What the status line says after a fetch, or null to leave it as it is. An
 * empty line makes room for `unshownStatus`.
 */
export function catchUpStatus({ pending, settled, elsewhere, expired, unmoved }: Settlement): string | null {
  // Said as soon as the place settles, as the change then leaves the overlay.
  if (elsewhere.length > 0) return ELSEWHERE_STATUS
  if (settled.length === 0 || pending.length > 0) return null
  return expired.length + unmoved.length > 0 ? '' : UP_TO_DATE_STATUS
}

/** Changes that left the page before the public file showed them. `checked` is false when it could not be loaded. */
export type Unshown = Pick<Settlement, 'expired' | 'unmoved'> & { checked: boolean }

/** What the status line says of the changes that left the page, or null while there are none. */
export function unshownStatus({ expired, unmoved, checked }: Unshown): string | null {
  const count = expired.length
  if (count > 0) {
    const changes = `${count} ${count === 1 ? 'change' : 'changes'}`
    const lead = checked
      ? `The public page does not show ${changes} yet.`
      : `The public page could not be checked for ${changes}.`
    return `${lead} Reload to check, or Re-publish from the gear menu.`
  }
  const place = unmoved[0]
  if (place?.kind !== 'place') return null
  return place.coords === null ? ROUTE_PLACE_STATUS : PLACE_NOT_SHOWN_STATUS
}
