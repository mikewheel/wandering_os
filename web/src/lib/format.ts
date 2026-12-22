/** Editorial date/time formatting — fixed en-US so the page reads the same everywhere. */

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

/** A length in seconds as m:ss, or h:mm:ss from an hour on; at least 0:01. */
export function formatDuration(sec: number): string {
  const total = Math.max(1, Math.round(sec))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const ss = String(total % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}
