import { z } from 'zod'
import { haversineMeters } from './geo.js'

/**
 * Privacy zones (PRD §4.6): permanent scrub filters enforced at client
 * capture-drop, publisher, MCP, and live.json; server layers read the server
 * copy, so scrubbing is retroactive. The circle is required (old clients
 * degrade to over-dropping); the optional `polygon` refines it. No `maskTo` →
 * in-zone data drops; with `maskTo` → coordinates relocate to the decoy point
 * (itself exempt). On overlap, drop beats mask. Full model: docs/DATA_MODEL.md.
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

const METERS_PER_DEGREE = 111_195

/** Distance from a point to the nearest edge, on a plane that touches the earth at the point. */
function metersToRing(lat: number, lon: number, ring: [number, number][]): number {
  const metersPerLon = METERS_PER_DEGREE * Math.cos((lat * Math.PI) / 180)
  const points = ring.map(([x, y]) => [(x - lon) * metersPerLon, (y - lat) * METERS_PER_DEGREE] as const)
  return Math.min(
    ...points.map(([bx, by], i) => {
      const [ax, ay] = points.at(i - 1)!
      const [dx, dy] = [bx - ax, by - ay]
      const lengthSquared = dx * dx + dy * dy
      const along = lengthSquared === 0 ? 0 : Math.min(1, Math.max(0, -(ax * dx + ay * dy) / lengthSquared))
      return Math.hypot(ax + along * dx, ay + along * dy)
    }),
  )
}

/**
 * Margin around a zone for stays. The phone sends nothing from inside a zone,
 * so time spent there is recorded as a stay at the last fix outside it. Covers
 * the widest fix spacing in the app (100 m) and the drift of a stay's average
 * position.
 */
export const STAY_ZONE_MARGIN_M = 250

/** Boundary counts as inside — the scrub errs private. `marginM` widens the zone. */
export function pointInZone(lat: number, lon: number, zone: PrivacyZone, marginM = 0): boolean {
  if (zone.polygon) {
    return (
      pointInRing(lat, lon, zone.polygon) ||
      (marginM > 0 && metersToRing(lat, lon, zone.polygon) <= marginM)
    )
  }
  return haversineMeters(lat, lon, zone.center.lat, zone.center.lon) <= zone.radiusM + marginM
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
export function zoneVerdict(
  lat: number,
  lon: number,
  zones: PrivacyZone[],
  marginM = 0,
): ZoneVerdict {
  if (isMaskTarget(lat, lon, zones)) return { kind: 'clear' }
  const matches = zones.filter((zone) => pointInZone(lat, lon, zone, marginM))
  if (matches.length === 0) return { kind: 'clear' }
  const dropper = matches.find((zone) => zone.maskTo === undefined)
  if (dropper) return { kind: 'drop', zone: dropper }
  const masker = matches[0]!
  return { kind: 'mask', zone: masker, lat: masker.maskTo!.lat, lon: masker.maskTo!.lon }
}
