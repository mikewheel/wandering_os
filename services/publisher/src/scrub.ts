import { pointInAnyZone, type PrivacyZone } from '@wos/shared'

/**
 * Publisher-side zone scrub (PRD §4.6 layer b, §9.2). Zones are permanent
 * scrub filters read from the server copy at publish time, so they apply
 * retroactively to fixes captured before the zone existed. The boundary
 * counts as inside (shared `pointInZone` uses ≤) — the scrub errs private.
 */
export interface LatLonPoint {
  lat: number
  lon: number
}

/** In-zone track/stay points are dropped entirely — the route gap is the feature. */
export function scrubTrackPoints<T extends LatLonPoint>(
  points: T[],
  zones: PrivacyZone[],
): T[] {
  if (zones.length === 0) return points
  return points.filter((point) => !pointInAnyZone(point.lat, point.lon, zones))
}

/**
 * Coordinates for a published content event: `null` when unknown or inside
 * any zone. The event's content survives — only the location is scrubbed.
 */
export function scrubEventCoords(
  lat: number | null,
  lon: number | null,
  zones: PrivacyZone[],
): LatLonPoint | null {
  if (lat === null || lon === null) return null
  if (pointInAnyZone(lat, lon, zones)) return null
  return { lat, lon }
}
