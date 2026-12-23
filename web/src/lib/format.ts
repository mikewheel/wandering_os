/** Editorial date, time and excerpt formatting — fixed en-US so the page reads the same everywhere. */

const TIME_FMT: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' }
const DAY_FMT: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' }
const DAY_YEAR_FMT: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', year: 'numeric' }

export function formatTime(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-US', TIME_FMT)
}

export function formatDayTime(iso: string): string {
  const d = new Date(iso)
  return `${d.toLocaleDateString('en-US', DAY_FMT)} · ${d.toLocaleTimeString('en-US', TIME_FMT)}`
}

export function formatDateRange(startIso: string, endIso: string | null): string {
  const start = new Date(startIso)
  if (!endIso) return `since ${start.toLocaleDateString('en-US', DAY_YEAR_FMT)}`
  const end = new Date(endIso)
  const sameDay = start.toDateString() === end.toDateString()
  if (sameDay) return start.toLocaleDateString('en-US', DAY_YEAR_FMT)
  const sameYear = start.getFullYear() === end.getFullYear()
  return sameYear
    ? `${start.toLocaleDateString('en-US', DAY_FMT)} – ${end.toLocaleDateString('en-US', DAY_YEAR_FMT)}`
    : `${start.toLocaleDateString('en-US', DAY_YEAR_FMT)} – ${end.toLocaleDateString('en-US', DAY_YEAR_FMT)}`
}

/** A trip's dates as `formatDateRange` gives them, with the hours of a one-day trip: two trips can share a day. */
export function formatTripDates(startIso: string, endIso: string | null): string {
  const dates = formatDateRange(startIso, endIso)
  const oneDay = endIso !== null && new Date(startIso).toDateString() === new Date(endIso).toDateString()
  return oneDay ? `${dates}, ${formatTime(startIso)} – ${formatTime(endIso)}` : dates
}

/** A length in seconds as m:ss, or h:mm:ss from an hour on; at least 0:01. */
export function formatDuration(sec: number): string {
  const total = Math.max(1, Math.round(sec))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const ss = String(total % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

/**
 * The start of a text, on one line and at most `max` characters long. A longer
 * text is cut after a whole word and ends in "…"; a first word longer than
 * that is cut by code point, so an emoji stays whole.
 */
export function firstWords(text: string, max: number): string {
  const line = text.trim().replace(/\s+/g, ' ')
  const chars = Array.from(line)
  if (chars.length <= max) return line
  const head = chars.slice(0, max).join('')
  const lastSpace = head.lastIndexOf(' ')
  return `${lastSpace === -1 ? chars.slice(0, max - 1).join('') : head.slice(0, lastSpace)}…`
}
