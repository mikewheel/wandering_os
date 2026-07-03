import { pointInAnyZone, type PrivacyZone } from '@wos/shared'

/**
 * Privacy scrubbing (PRD §7.3) — every tool output passes through here.
 *
 * (a) rows/points/events whose lat/lon falls inside a privacy zone are dropped
 *     — including inside `query_graph` results;
 * (b) device-metadata keys are stripped (belt-and-suspenders: the graph never
 *     stores them, §6.1);
 * (c) route LineStrings get in-zone coordinates removed — the gap IS the
 *     feature.
 *
 * 100% branch coverage is CI-enforced (PRD §15): bugs here are silent leaks.
 */

/** §7.3(b): keys that must never leave a friend-facing surface. */
const DEVICE_KEY_RE = /^(idfv|battery.*|thermal.*|lowPowerMode|systemVersion|model)$/i

export function isDeviceKey(key: string): boolean {
  return DEVICE_KEY_RE.test(key)
}

type Rec = Record<string, unknown>

const isRecord = (value: unknown): value is Rec =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Strip device-metadata keys recursively. Class instances (e.g. neo4j Node
 * rows out of query_graph) collapse to plain objects — exactly what we want
 * before JSON serialization.
 */
export function stripDeviceKeys<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripDeviceKeys(item)) as unknown as T
  }
  if (isRecord(value)) {
    const out: Rec = {}
    for (const [key, item] of Object.entries(value)) {
      if (isDeviceKey(key)) continue
      out[key] = stripDeviceKeys(item)
    }
    return out as T
  }
  return value
}

/**
 * The lat/lon pair a value carries, if it looks like one: canonical `lat`/`lon`
 * (§6.1 node properties) or the v0.1.0 CoreLocation names.
 */
export function coordOf(value: unknown): { lat: number; lon: number } | null {
  if (!isRecord(value)) return null
  const lat = value.lat ?? value.latitude
  const lon = value.lon ?? value.longitude
  if (typeof lat !== 'number' || typeof lon !== 'number') return null
  return { lat, lon }
}

/**
 * §7.3(a): does this row carry a zone-interior coordinate anywhere? The spec
 * floor is "top-level or nested one level"; we recurse to any depth because
 * the scrub errs private — a deeper pair is still a leak.
 */
export function containsZoneCoord(value: unknown, zones: PrivacyZone[]): boolean {
  const coord = coordOf(value)
  if (coord !== null && pointInAnyZone(coord.lat, coord.lon, zones)) return true
  if (Array.isArray(value)) {
    return value.some((item) => containsZoneCoord(item, zones))
  }
  if (isRecord(value)) {
    return Object.values(value).some((item) => containsZoneCoord(item, zones))
  }
  return false
}

/** Drop zone-interior rows, strip device keys from the survivors. */
export function scrubRows<T>(rows: T[], zones: PrivacyZone[]): T[] {
  return rows
    .filter((row) => !containsZoneCoord(row, zones))
    .map((row) => stripDeviceKeys(row))
}

/**
 * §7.3(c): remove in-zone positions from a GeoJSON coordinate list
 * ([lon, lat] order). The resulting gap in the LineString is deliberate.
 */
export function scrubLineStringCoords(
  coords: [number, number][],
  zones: PrivacyZone[],
): [number, number][] {
  return coords.filter(([lon, lat]) => !pointInAnyZone(lat, lon, zones))
}
