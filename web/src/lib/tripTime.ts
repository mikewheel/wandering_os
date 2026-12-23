import type { TripMeta } from '../types'
import { formatDayTime } from './format'

/**
 * Times in the owner's edit dialog. The dialog shows and reads an event's time
 * as the clock read on the trip: at the trip's UTC offset (`trip.tzOffsetMin`
 * in data.json), or in the browser's own zone when the page has none. A fixed
 * offset needs no time-zone database, and `null` stands for the browser's zone
 * throughout. The cards keep showing every time in the reader's own zone.
 *
 * Values are those of an `<input type="datetime-local">`: `2026-06-26T11:03:41`.
 */

const MINUTE_MS = 60_000

/** The browser's UTC offset at an instant, in minutes east of UTC: -420 for UTC−07:00. */
export function browserOffsetMin(at: string | number): number {
  // getTimezoneOffset counts minutes west of UTC; 0 - x keeps UTC a plain zero.
  return 0 - new Date(at).getTimezoneOffset()
}

/** "UTC−07:00", "UTC+05:30" or "UTC+00:00", with a true minus sign. */
export function offsetLabel(offsetMin: number): string {
  const minutes = Math.abs(offsetMin)
  const hh = String(Math.floor(minutes / 60)).padStart(2, '0')
  const mm = String(minutes % 60).padStart(2, '0')
  return `UTC${offsetMin < 0 ? '\u2212' : '+'}${hh}:${mm}`
}

/** The wall-clock time of an instant at a UTC offset, to the second, as a datetime-local value. */
export function toLocalInputValue(iso: string, offsetMin: number | null): string {
  const at = Date.parse(iso)
  const offset = offsetMin ?? browserOffsetMin(at)
  return new Date(at + offset * MINUTE_MS).toISOString().slice(0, 19)
}

/**
 * Whether the browser's picker for a datetime-local field sets seconds.
 *
 * WebKit's on iOS and iPadOS sets whole minutes and writes a value without
 * seconds, in Safari, in other browsers built on it and in the app's Blog
 * tab. Only those builds of WebKit know the CSS property
 * `-webkit-touch-callout`; desktop Safari, Chromium and Firefox do not.
 * Chrome's picker on Android sets whole minutes too and counts as one with
 * seconds here, so a value without them names :00 there.
 *
 * `supports` is injectable for unit tests; jsdom has no `CSS`.
 */
export const pickerSetsSeconds = (
  supports: ((property: string, value: string) => boolean) | undefined =
    typeof CSS === 'undefined' ? undefined : CSS.supports?.bind(CSS),
): boolean => !supports?.('-webkit-touch-callout', 'none')

/** A datetime-local value. The input offers seconds and may still write a fraction, which is ignored. */
const LOCAL_VALUE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/

/**
 * The instant, as an ISO string, that a datetime-local value names at a UTC
 * offset; null for a value that names no time.
 *
 * A value without seconds names `second`, by default :00, as the HTML spec
 * writes a time on the minute: Chromium's field shows 11:03:00 and holds
 * `2026-06-26T11:03`. The field does not show milliseconds, so the instant
 * keeps those of `original`, the event's own time, and an untouched field
 * names that time. In the browser's zone an hour comes twice when summer time
 * ends; a time in it names the first of the two, unless it is the original's.
 */
export function fromLocalInputValue(
  value: string,
  offsetMin: number | null,
  original: string,
  second = 0,
): string | null {
  const match = LOCAL_VALUE.exec(value.trim())
  if (!match) return null
  const [year, month, day, hour, minute] = match.slice(1, 6).map(Number) as [number, number, number, number, number]
  const sec = match[6] === undefined ? second : Number(match[6])
  const ms = new Date(original).getUTCMilliseconds()
  if (hour > 23 || minute > 59 || sec > 59) return null
  const wall = new Date(Date.UTC(year, month - 1, day, hour, minute, sec, ms))
  // Date.UTC rolls February 30 over into March, and reads a year below 100 as 19xx.
  if (wall.getUTCFullYear() !== year || wall.getUTCMonth() !== month - 1 || wall.getUTCDate() !== day) {
    return null
  }
  if (offsetMin !== null) return new Date(wall.getTime() - offsetMin * MINUTE_MS).toISOString()
  // The browser's zone, with its summer time: the Date constructor reads local
  // time, and takes the first of two instants that show the same.
  if (wall.toISOString().slice(0, 19) === toLocalInputValue(original, null)) return new Date(original).toISOString()
  return new Date(year, month - 1, day, hour, minute, sec, ms).toISOString()
}

/**
 * Why an event cannot take the time `t`, or null when it can. The API
 * refuses a time outside the trip, and one more than five minutes ahead of
 * its own clock.
 */
export function timeProblem(t: string, trip: Pick<TripMeta, 'startedAt' | 'endedAt'>, now: number): string | null {
  const at = Date.parse(t)
  if (at > now) return 'That time is in the future.'
  if (at < Date.parse(trip.startedAt)) return 'That is before the trip started.'
  if (trip.endedAt !== null && at > Date.parse(trip.endedAt)) return 'That is after the trip ended.'
  return null
}

/**
 * The time the edit dialog's field gives an event, or null when it names none.
 *
 * Where the picker sets whole minutes, a value without seconds keeps those of
 * `original`, the event's own time, so the event's own minute picked again is
 * its own time. In a minute where the trip starts or ends, or the present one,
 * they can put the event outside the trip or past `now`. It then takes :00, or
 * the trip's start or end where :00 is outside the trip too.
 */
export function pickedTime(
  value: string,
  original: string,
  trip: Pick<TripMeta, 'startedAt' | 'endedAt' | 'tzOffsetMin'>,
  now: number,
  setsSeconds = pickerSetsSeconds(),
): string | null {
  const offset = trip.tzOffsetMin ?? null
  const onTheMinute = fromLocalInputValue(value, offset, original)
  if (setsSeconds) return onTheMinute
  const kept = fromLocalInputValue(value, offset, original, new Date(original).getUTCSeconds())
  if (kept === null || onTheMinute === null || Date.parse(kept) === Date.parse(original)) return kept
  const inMinute = (t: string | null): t is string => t !== null && toLocalInputValue(t, offset).startsWith(value)
  const times = [kept, onTheMinute, trip.startedAt, trip.endedAt].filter(inMinute)
  return times.find((t) => timeProblem(t, trip, now) === null) ?? kept
}

/** The zone the time field shows: the trip's offset, or the browser's at the instant `at` when the trip has none. */
export function zoneLabel(offsetMin: number | null, at: string): string {
  return offsetMin === null
    ? `Your time zone (${offsetLabel(browserOffsetMin(at))})`
    : `Trip time (${offsetLabel(offsetMin)})`
}

/**
 * How the page shows the instant `t`, in the reader's own zone, when that
 * differs from the offset the time field shows it at; null when they agree.
 */
export function readerTime(t: string, offsetMin: number | null): string | null {
  if (offsetMin === null || browserOffsetMin(t) === offsetMin) return null
  return formatDayTime(t)
}
