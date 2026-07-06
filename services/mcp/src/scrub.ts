import { zoneVerdict, type PrivacyZone } from '@wos/shared'

/**
 * Privacy scrubbing (PRD §7.3) — every tool output passes through here.
 *
 * (a) rows/points/events whose lat/lon falls inside a privacy zone are dropped
 *     — including inside `query_graph` results;
 * (b) device-metadata keys are stripped (belt-and-suspenders: the graph never
 *     stores them, §6.1);
 * (c) route LineStrings get in-zone coordinates removed — the gap IS the
 *     feature;
 * (d) zones with `maskTo` relocate key-named coordinates to the mask target
 *     instead of dropping (West End → North Station). Anything that cannot be
 *     rewritten safely (aliased/anonymous numeric pairs) still drops — the
 *     scrub errs private.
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

const plausibleLat = (n: number): boolean => n >= -90 && n <= 90
const plausibleLon = (n: number): boolean => n >= -180 && n <= 180

/** In-zone for scrub purposes: drop AND mask verdicts both count (mask targets don't). */
const inScrubZone = (lat: number, lon: number, zones: PrivacyZone[]): boolean =>
  zoneVerdict(lat, lon, zones).kind !== 'clear'

/**
 * §7.3(a)/(d): rewrite key-named coordinates at any depth. Mask zones relocate
 * the pair to the mask target; drop zones null it out — the row's non-spatial
 * content survives, matching the publisher (DECISION, JULY4 report S5: the
 * public blog already shows a drop-zone note's text with coords:null, so MCP
 * hiding the whole row protected nothing and made friends see less than the
 * public). Only `lat`/`lon` (and the v0.1.0 `latitude`/`longitude`) keys are
 * rewritten — anonymous pairs can't be attributed safely and are left for the
 * drop check in `containsZoneCoord`, which stays the unweakened final gate.
 */
export function rewriteZoneCoords<T>(value: T, zones: PrivacyZone[]): T {
  if (Array.isArray(value)) {
    return value.map((item) => rewriteZoneCoords(item, zones)) as unknown as T
  }
  if (!isRecord(value)) return value
  const out: Rec = {}
  for (const [key, item] of Object.entries(value)) {
    out[key] = rewriteZoneCoords(item, zones)
  }
  const coord = coordOf(out)
  if (coord !== null) {
    const verdict = zoneVerdict(coord.lat, coord.lon, zones)
    if (verdict.kind === 'mask') {
      if (typeof out.lat === 'number') out.lat = verdict.lat
      if (typeof out.lon === 'number') out.lon = verdict.lon
      if (typeof out.latitude === 'number') out.latitude = verdict.lat
      if (typeof out.longitude === 'number') out.longitude = verdict.lon
    } else if (verdict.kind === 'drop') {
      if (typeof out.lat === 'number') out.lat = null
      if (typeof out.lon === 'number') out.lon = null
      if (typeof out.latitude === 'number') out.latitude = null
      if (typeof out.longitude === 'number') out.longitude = null
    }
  }
  return out as T
}

/**
 * Aliasing defense: `query_graph` callers control column names, so
 * `RETURN g.lat AS x, g.lon AS y` (or `collect([g.lat, g.lon])`) would slip
 * past a key-name check. Any ordered pair of numbers in the SAME container
 * that lands inside a zone as (lat, lon) marks the row — false positives are
 * acceptable (the scrub errs private). A determined adversary could still
 * exfiltrate via arithmetic or string casts; query_graph protects against
 * accidental leakage by friendly agents, not adversarial queries.
 */
function numericPairInZone(values: unknown[], zones: PrivacyZone[]): boolean {
  const nums = values.filter((item): item is number => typeof item === 'number')
  for (let i = 0; i < nums.length; i += 1) {
    const lat = nums[i]!
    if (!plausibleLat(lat)) continue
    for (let j = 0; j < nums.length; j += 1) {
      if (i === j) continue
      const lon = nums[j]!
      if (plausibleLon(lon) && inScrubZone(lat, lon, zones)) return true
    }
  }
  return false
}

/**
 * §7.3(a): does this row carry a zone-interior coordinate anywhere? The spec
 * floor is "top-level or nested one level"; we recurse to any depth because
 * the scrub errs private — a deeper pair is still a leak. Both key-named
 * pairs and same-container anonymous numeric pairs are checked.
 */
export function containsZoneCoord(value: unknown, zones: PrivacyZone[]): boolean {
  const coord = coordOf(value)
  if (coord !== null && inScrubZone(coord.lat, coord.lon, zones)) return true
  if (Array.isArray(value)) {
    if (numericPairInZone(value, zones)) return true
    return value.some((item) => containsZoneCoord(item, zones))
  }
  if (isRecord(value)) {
    const values = Object.values(value)
    if (numericPairInZone(values, zones)) return true
    return values.some((item) => containsZoneCoord(item, zones))
  }
  return false
}

/**
 * Rewrite what can be rewritten (mask-zone coords relocate, drop-zone coords
 * null out), drop what remains zone-interior (unattributable aliased pairs),
 * strip device keys from the survivors. `containsZoneCoord` stays in the
 * pipeline as the final gate: if a rewrite ever misses a key-named pair, the
 * row still drops rather than leaking.
 */
export function scrubRows<T>(rows: T[], zones: PrivacyZone[]): T[] {
  return rows
    .map((row) => rewriteZoneCoords(row, zones))
    .filter((row) => !containsZoneCoord(row, zones))
    .map((row) => stripDeviceKeys(row))
}

/**
 * Takedown overlay (UNPUBLISH plan step 4, joins the §7.3 scrub list): does
 * this row reference a hidden trip anywhere? ANY string equal to a hidden
 * tripId marks the row — not just `tripId`-named keys — because query_graph
 * callers control column names (`RETURN t.tripId AS x` must not slip past).
 * False positives (prose that exactly equals a hidden trip id) are
 * acceptable: the scrub errs private.
 */
export function containsHiddenTripRef(value: unknown, hidden: ReadonlySet<string>): boolean {
  if (typeof value === 'string') return hidden.has(value)
  if (Array.isArray(value)) {
    return value.some((item) => containsHiddenTripRef(item, hidden))
  }
  if (isRecord(value)) {
    return Object.values(value).some((item) => containsHiddenTripRef(item, hidden))
  }
  return false
}

/**
 * Drop rows referencing hidden trips. A hidden trip must be indistinguishable
 * from one that never existed — the whole row goes, never a redacted husk (a
 * husk would leak that something was taken down).
 */
export function dropHiddenTripRows<T>(rows: T[], hidden: ReadonlySet<string>): T[] {
  if (hidden.size === 0) return rows
  return rows.filter((row) => !containsHiddenTripRef(row, hidden))
}

/**
 * §7.3(c)/(d): drop-zone positions vanish from a GeoJSON coordinate list
 * ([lon, lat] order) — the gap is deliberate; mask-zone positions substitute
 * the mask target, with a masked run collapsing to a single decoy position.
 */
export function scrubLineStringCoords(
  coords: [number, number][],
  zones: PrivacyZone[],
): [number, number][] {
  const out: [number, number][] = []
  let previousMasked: [number, number] | null = null
  for (const [lon, lat] of coords) {
    const verdict = zoneVerdict(lat, lon, zones)
    if (verdict.kind === 'drop') continue
    if (verdict.kind === 'clear') {
      out.push([lon, lat])
      previousMasked = null
      continue
    }
    const masked: [number, number] = [verdict.lon, verdict.lat]
    if (previousMasked !== null && previousMasked[0] === masked[0] && previousMasked[1] === masked[1]) {
      continue
    }
    out.push(masked)
    previousMasked = masked
  }
  return out
}
