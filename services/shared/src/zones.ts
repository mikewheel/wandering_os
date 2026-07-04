import { z } from 'zod'
import { haversineMeters } from './geo.js'

/**
 * Privacy zones are permanent scrub filters (PRD §4.6): enforced at client
 * capture-drop, publisher, MCP, and live.json. Server layers always use the
 * server copy so scrubbing is retroactive.
 *
 * Two shapes:
 * - circle (v1): `center` + `radiusM` — what the shipped app understands.
 * - polygon geofence (v1.1): optional `polygon` ring ([lon, lat] vertices,
 *   GeoJSON order) refines the zone to a neighborhood boundary. The bounding
 *   circle stays REQUIRED so old clients degrade to over-dropping inside the
 *   circle — errs private, never leaks.
 *
 * Two behaviors at the exit layers:
 * - no `maskTo` (default): in-zone data is dropped — the gap is the feature.
 * - `maskTo`: in-zone coordinates are relocated to the mask point (e.g. the
 *   whole West End masks to the North Station commuter rail platform). The
 *   mask point is publicly claimed by design, so it is exempt from scrubbing
 *   even when it lies inside its own zone.
 */
const latSchema = z.number().min(-90).max(90)
const lonSchema = z.number().min(-180).max(180)

/** [lon, lat] — GeoJSON position order, matching published route coordinates. */
const ringVertexSchema = z.tuple([lonSchema, latSchema])

export const zoneSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  center: z.object({
    lat: latSchema,
    lon: lonSchema,
  }),
  radiusM: z.number().positive().default(400),
  kind: z.enum(['home', 'lodging']),
  /** Optional geofence ring, [lon, lat] order; closing vertex optional. */
  polygon: z.array(ringVertexSchema).min(3).optional(),
  /** Present → in-zone data masks to this point instead of dropping. */
  maskTo: z
    .object({ lat: latSchema, lon: lonSchema, name: z.string().min(1).optional() })
    .optional(),
})
export type PrivacyZone = z.infer<typeof zoneSchema>

export const zoneListSchema = z.object({ zones: z.array(zoneSchema) })

/** Colinearity/on-edge tolerance in degrees (≈ 0.1 mm) — boundary errs private. */
const EDGE_EPS = 1e-9

const onSegment = (
  lon: number,
  lat: number,
  [ax, ay]: [number, number],
  [bx, by]: [number, number],
): boolean => {
  const cross = (bx - ax) * (lat - ay) - (by - ay) * (lon - ax)
  if (Math.abs(cross) > EDGE_EPS) return false
  const dot = (lon - ax) * (lon - bx) + (lat - ay) * (lat - by)
  return dot <= EDGE_EPS
}

/**
 * Ray casting in plate-carrée lon/lat space — fine at neighborhood scale away
 * from the poles/antimeridian. Points on an edge or vertex count as inside.
 */
function pointInRing(lat: number, lon: number, ring: [number, number][]): boolean {
  // tolerate closed rings (first vertex repeated last)
  const [first, last] = [ring[0]!, ring[ring.length - 1]!]
  const open = first[0] === last[0] && first[1] === last[1] ? ring.slice(0, -1) : ring
  let inside = false
  for (let i = 0, j = open.length - 1; i < open.length; j = i, i += 1) {
    const a = open[j]!
    const b = open[i]!
    if (onSegment(lon, lat, a, b)) return true
    const intersects =
      a[1] > lat !== b[1] > lat && lon < ((b[0] - a[0]) * (lat - a[1])) / (b[1] - a[1]) + a[0]
    if (intersects) inside = !inside
  }
  return inside
}

/** Boundary counts as inside — the scrub errs private. */
export function pointInZone(lat: number, lon: number, zone: PrivacyZone): boolean {
  if (zone.polygon) return pointInRing(lat, lon, zone.polygon)
  return haversineMeters(lat, lon, zone.center.lat, zone.center.lon) <= zone.radiusM
}

export function pointInAnyZone(lat: number, lon: number, zones: PrivacyZone[]): boolean {
  return zones.some((zone) => pointInZone(lat, lon, zone))
}

/** Mask targets compare exactly as stored (they round-trip through JSON). */
const isMaskTarget = (lat: number, lon: number, zones: PrivacyZone[]): boolean =>
  zones.some((zone) => zone.maskTo !== undefined && zone.maskTo.lat === lat && zone.maskTo.lon === lon)

export type ZoneVerdict =
  | { kind: 'clear' }
  | { kind: 'drop'; zone: PrivacyZone }
  | { kind: 'mask'; zone: PrivacyZone; lat: number; lon: number }

/**
 * What the exit layers must do with a coordinate. Overlaps resolve strictest
 * first: any matching zone without `maskTo` drops the point (errs private);
 * otherwise the first matching mask zone relocates it. A zone's own mask
 * target is always publishable — the decoy must never be re-scrubbed.
 */
export function zoneVerdict(lat: number, lon: number, zones: PrivacyZone[]): ZoneVerdict {
  if (isMaskTarget(lat, lon, zones)) return { kind: 'clear' }
  const matches = zones.filter((zone) => pointInZone(lat, lon, zone))
  if (matches.length === 0) return { kind: 'clear' }
  const dropper = matches.find((zone) => zone.maskTo === undefined)
  if (dropper) return { kind: 'drop', zone: dropper }
  const masker = matches[0]!
  return { kind: 'mask', zone: masker, lat: masker.maskTo!.lat, lon: masker.maskTo!.lon }
}
