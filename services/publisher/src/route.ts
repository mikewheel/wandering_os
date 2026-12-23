/** Route cap (PRD §9.2): a published LineString carries at most 2,000 points. */
export const MAX_ROUTE_POINTS = 2000

export { round6 } from '@wos/shared'

/**
 * Nth-point decimation keeping first and last (indices are strictly
 * increasing, so order is preserved and nothing duplicates). Acceptable per
 * §9.2; upgrade path: @turf/simplify (Ramer–Douglas–Peucker) preserves shape
 * better at the same budget if street-corner fidelity ever matters.
 */
export function decimate<T>(points: T[], max = MAX_ROUTE_POINTS): T[] {
  if (points.length <= max) return points
  const step = (points.length - 1) / (max - 1)
  const out: T[] = []
  for (let i = 0; i < max; i += 1) {
    out.push(points[Math.round(i * step)]!)
  }
  return out
}
