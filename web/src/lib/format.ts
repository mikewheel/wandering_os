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
