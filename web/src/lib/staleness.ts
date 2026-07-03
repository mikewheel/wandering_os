/**
 * Live staleness (PRD §9.3): storytelling, not an error. Silence under 15
 * minutes is normal capture cadence; beyond it, the page narrates the gap —
 * "Last heard from Mike 2h 14m ago" — off-grid suspense included.
 */

export const STALE_THRESHOLD_MS = 15 * 60_000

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
