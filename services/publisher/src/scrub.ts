import { zoneVerdict, type PrivacyZone } from '@wos/shared'

/**
 * Publisher-side zone scrub (PRD §4.6 layer b, §9.2). Zones are permanent
 * scrub filters read from the server copy at publish time, so they apply
 * retroactively to fixes captured before the zone existed. The boundary
 * counts as inside (shared `pointInZone` uses ≤) — the scrub errs private.
 *
 * Zones without `maskTo` drop in-zone points — the route gap is the feature.
 * Zones with `maskTo` relocate in-zone points to the mask target instead
 * (e.g. the whole West End masks to the North Station commuter platform).
 */
export interface LatLonPoint {
  lat: number
  lon: number
}

export interface ScrubTrackOptions {
  /**
   * Collapse a consecutive run of points masked to the same target into one —
   * for route LineStrings, where N identical decoy fixes add nothing. Stays
   * must NOT collapse: two masked stays are still two distinct dwells.
   */
  collapseMaskRuns?: boolean
  /** Treat points this close to a zone as inside it. */
  marginM?: number
}

export function scrubTrackPoints<T extends LatLonPoint>(
  points: T[],
  zones: PrivacyZone[],
  opts: ScrubTrackOptions = {},
): T[] {
  if (zones.length === 0) return points
  const out: T[] = []
  let previousMasked: { lat: number; lon: number } | null = null
  for (const point of points) {
    const verdict = zoneVerdict(point.lat, point.lon, zones, opts.marginM)
    if (verdict.kind === 'drop') continue
    if (verdict.kind === 'clear') {
      out.push(point)
      previousMasked = null
      continue
    }
    const masked = { lat: verdict.lat, lon: verdict.lon }
    if (
      opts.collapseMaskRuns &&
      previousMasked !== null &&
      previousMasked.lat === masked.lat &&
      previousMasked.lon === masked.lon
    ) {
      continue
    }
    out.push({ ...point, ...masked })
    previousMasked = masked
  }
  return out
}

/**
 * Coordinates for a published content event: `null` when unknown or inside a
 * maskless zone; the mask target when inside a mask zone. The event's content
 * survives either way — only the location is scrubbed.
 */
export function scrubEventCoords(
  lat: number | null,
  lon: number | null,
  zones: PrivacyZone[],
): LatLonPoint | null {
  if (lat === null || lon === null) return null
  const verdict = zoneVerdict(lat, lon, zones)
  if (verdict.kind === 'drop') return null
  if (verdict.kind === 'mask') return { lat: verdict.lat, lon: verdict.lon }
  return { lat, lon }
}
