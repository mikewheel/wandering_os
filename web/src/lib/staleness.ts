/**
 * Live staleness (PRD §9.3): storytelling, not an error. Silence under 15
 * minutes is normal capture cadence; beyond it, the page narrates the gap —
 * "Last heard from Mike 2h 14m ago" — off-grid suspense included.
 */

export const STALE_THRESHOLD_MS = 15 * 60_000

export const LIVE_MAX_AGE_MS = 6 * 60 * 60_000 // banner auto-retires after 6h of silence

/** A trip counts as live only if its status is 'live' AND it was heard from within the ceiling. */
export function isEffectivelyLive(
  status: string,
  lastActivityIso: string | null | undefined,
  nowMs: number,
): boolean {
  if (status !== 'live') return false
  if (!lastActivityIso) return true // no timestamp yet — never hide a genuinely-live trip
  const last = Date.parse(lastActivityIso)
  if (Number.isNaN(last)) return true // unparseable — same
  return nowMs - last <= LIVE_MAX_AGE_MS
}

export function formatAgo(deltaMs: number): string {
  const totalMin = Math.floor(deltaMs / 60_000)
  const days = Math.floor(totalMin / 1440)
  const hours = Math.floor((totalMin % 1440) / 60)
  const mins = totalMin % 60
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`
  return `${Math.max(1, totalMin)}m`
}

/** Null while fresh (≤ 15 min); otherwise the banner line. */
export function stalenessMessage(lastEventAtIso: string, nowMs: number): string | null {
  const last = Date.parse(lastEventAtIso)
  if (Number.isNaN(last)) return null
  const delta = nowMs - last
  if (delta <= STALE_THRESHOLD_MS) return null
  return `Last heard from Mike ${formatAgo(delta)} ago`
}
