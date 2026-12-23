import { STAY_ZONE_MARGIN_M, zoneVerdict, type PrivacyZone, type RunFn } from '@wos/shared'
import type { DeletedNode } from './deletedEvents.js'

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
 *     scrub errs private;
 * (e) a stay close to a zone counts as inside it, because time spent in a zone
 *     is recorded at the last fix outside.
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
const inScrubZone = (lat: number, lon: number, zones: PrivacyZone[], marginM: number): boolean =>
  zoneVerdict(lat, lon, zones, marginM).kind !== 'clear'

const marginOf = (record: Rec, marginM: number): number =>
  record.type === 'stay' ? Math.max(marginM, STAY_ZONE_MARGIN_M) : marginM

/** What a fix measured besides its coordinates, in both spellings. It describes the real place, beside a decoy too. */
const MEASURED_KEYS = ['alt', 'hAcc', 'altitude', 'horizontalAccuracy']

/**
 * §7.3(a)/(d): rewrite key-named coordinates at any depth. Mask zones relocate
 * the pair to the mask target; drop zones null it out — the row's non-spatial
 * content survives, matching the publisher (DECISION, JULY4 report S5: the
 * public blog already shows a drop-zone note's text with coords:null, so MCP
 * hiding the whole row protected nothing and made friends see less than the
 * public). Only `lat`/`lon` (and the v0.1.0 `latitude`/`longitude`) keys are
 * rewritten, and the altitude and accuracy beside them go to null in either
 * kind of zone — anonymous pairs can't be attributed safely and are left for the
 * drop check in `containsZoneCoord`, which stays the unweakened final gate.
 */
export function rewriteZoneCoords<T>(value: T, zones: PrivacyZone[], marginM = 0): T {
  if (Array.isArray(value)) {
    return value.map((item) => rewriteZoneCoords(item, zones, marginM)) as unknown as T
  }
  if (!isRecord(value)) return value
  const out: Rec = {}
  for (const [key, item] of Object.entries(value)) {
    out[key] = rewriteZoneCoords(item, zones, marginM)
  }
  const coord = coordOf(out)
  if (coord !== null) {
    const verdict = zoneVerdict(coord.lat, coord.lon, zones, marginOf(out, marginM))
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
    if (verdict.kind !== 'clear') {
      for (const key of MEASURED_KEYS) if (typeof out[key] === 'number') out[key] = null
    }
  }
  return out as T
}

/**
 * Aliasing defense: `query_graph` callers control column names, so
 * `RETURN g.lat AS x, g.lon AS y` (or `collect([g.lat, g.lon])`) would slip
 * past a key-name check. Any ordered pair of numbers in the SAME container
 * that lands inside a zone as (lat, lon) marks the row — false positives are
 * acceptable (the scrub errs private). The check sees only numbers, and only a
 * pair inside one container, so `toString(g.lat)` or one coordinate per row
 * passes it. query_graph answers the owner token only for that reason (§7.1).
 */
function numericPairInZone(values: unknown[], zones: PrivacyZone[], marginM: number): boolean {
  const nums = values.filter((item): item is number => typeof item === 'number')
  for (let i = 0; i < nums.length; i += 1) {
    const lat = nums[i]!
    if (!plausibleLat(lat)) continue
    for (let j = 0; j < nums.length; j += 1) {
      if (i === j) continue
      const lon = nums[j]!
      if (plausibleLon(lon) && inScrubZone(lat, lon, zones, marginM)) return true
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
export function containsZoneCoord(value: unknown, zones: PrivacyZone[], marginM = 0): boolean {
  const coord = coordOf(value)
  if (coord !== null && inScrubZone(coord.lat, coord.lon, zones, marginOf(value as Rec, marginM))) {
    return true
  }
  if (Array.isArray(value)) {
    if (numericPairInZone(value, zones, marginM)) return true
    return value.some((item) => containsZoneCoord(item, zones, marginM))
  }
  if (isRecord(value)) {
    const values = Object.values(value)
    if (numericPairInZone(values, zones, marginOf(value, marginM))) return true
    return values.some((item) => containsZoneCoord(item, zones, marginM))
  }
  return false
}

/**
 * Rewrite what can be rewritten (mask-zone coords relocate, drop-zone coords
 * null out), drop what remains zone-interior (unattributable aliased pairs),
 * strip device keys from the survivors. `containsZoneCoord` stays in the
 * pipeline as the final gate: if a rewrite ever misses a key-named pair, the
 * row still drops rather than leaking. Pass `marginM` for rows that may be
 * stays without saying so.
 */
export function scrubRows<T>(rows: T[], zones: PrivacyZone[], marginM = 0): T[] {
  return rows
    .map((row) => rewriteZoneCoords(row, zones, marginM))
    .filter((row) => !containsZoneCoord(row, zones, marginM))
    .map((row) => stripDeviceKeys(row))
}

/**
 * Takedown overlay (UNPUBLISH plan step 4, joins the §7.3 scrub list): does
 * this row reference a hidden trip anywhere? ANY string equal to a hidden
 * tripId marks the row — not just `tripId`-named keys — because query_graph
 * callers control column names (`RETURN t.tripId AS x` must not slip past).
 * False positives (prose that exactly equals a hidden trip id) are
 * acceptable: the scrub errs private. A key built from a tripId, such as a
 * Day's `<tripId>#<date>`, counts as a reference to that trip.
 */
export function containsHiddenTripRef(value: unknown, hidden: ReadonlySet<string>): boolean {
  if (typeof value === 'string') return hidden.has(value) || hidden.has(keyPrefix(value))
  if (Array.isArray(value)) {
    return value.some((item) => containsHiddenTripRef(item, hidden))
  }
  if (isRecord(value)) {
    return Object.values(value).some((item) => containsHiddenTripRef(item, hidden))
  }
  return false
}

/** The part of a composite key before its first `#`, or the whole string when it has none. */
function keyPrefix(value: string): string {
  const hash = value.indexOf('#')
  return hash === -1 ? value : value.slice(0, hash)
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
 * Value fingerprint of the hidden trips' subgraph (takedown hardening).
 *
 * `containsHiddenTripRef` above only bites when the hidden tripId STRING
 * physically appears in a row — but query_graph callers control the
 * projection: `MATCH (t:Trip) RETURN t.name` returns a hidden trip's name
 * with no tripId anywhere in the row. The fingerprint closes that hole by
 * matching on the hidden subgraph's identifying VALUES instead of its id.
 */
export interface HiddenTripValues {
  strings: ReadonlySet<string>
  numbers: ReadonlySet<number>
}

/**
 * Keys whose string values are too low-entropy to fingerprint: `archived` or
 * `note` in the set would drop every archived trip / every note row — the
 * scrub errs private, but not THAT private.
 */
const LOW_ENTROPY_KEY_RE = /^(status|type|tz|tzOffsetMin|mime)$/

/**
 * A withheld trip's `live` status is fingerprinted all the same: the trip in
 * progress is the one live trip unless an older one never got its
 * `trip_end`, so `RETURN t.status` would otherwise show that a withheld trip
 * is under way. Rows of such an older trip that carry `live` drop too.
 */
const isLiveStatus = (key: string, value: string): boolean => key === 'status' && value === 'live'

/**
 * Numbers are fingerprinted only under the coordinate/instant keys (`endT` is
 * the end of a stay) — epoch millis and 6-decimal degrees carry enough
 * entropy to identify a hidden fix, while counts/durations (`durationMin: 30`)
 * would collide with every aggregate a visible-trip query returns.
 */
const NUMERIC_IDENTIFYING_KEY_RE = /^(t|endT|lat|lon)$/

/**
 * Harvest the identifying values out of the hidden-subgraph rows the server
 * loads (trip properties, INCLUDES'd node properties, covered days'
 * properties). Strings are included unless their key is low-entropy (a
 * keyless string — e.g. an array element — is included: errs private), and a
 * `live` status is included; numbers only under
 * t/endT/lat/lon, with arrays inheriting the key of the property that holds them
 * (so `collect(g.t)` fingerprints every element).
 */
export function collectHiddenTripValues(rows: unknown[]): HiddenTripValues {
  const strings = new Set<string>()
  const numbers = new Set<number>()
  const harvest = (value: unknown, key?: string): void => {
    if (typeof value === 'string') {
      if (key === undefined || !LOW_ENTROPY_KEY_RE.test(key) || isLiveStatus(key, value)) {
        strings.add(value)
      }
      return
    }
    if (typeof value === 'number') {
      if (key !== undefined && NUMERIC_IDENTIFYING_KEY_RE.test(key)) numbers.add(value)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) harvest(item, key)
      return
    }
    if (isRecord(value)) {
      for (const [k, item] of Object.entries(value)) harvest(item, k)
    }
  }
  harvest(rows)
  return { strings, numbers }
}

/**
 * Does this row carry any value harvested from a hidden trip's subgraph, at
 * any depth? False positives (a visible row that happens to share a hidden
 * value) are acceptable — the scrub errs private. Like the zone aliasing
 * defense above, it compares stored values, so a value the query computes,
 * such as `round(g.lat, 4)` or `toUpper(t.name)`, passes it (§7.3).
 */
export function containsHiddenTripValue(value: unknown, values: HiddenTripValues): boolean {
  if (typeof value === 'string') return values.strings.has(value)
  if (typeof value === 'number') return values.numbers.has(value)
  if (Array.isArray(value)) {
    return value.some((item) => containsHiddenTripValue(item, values))
  }
  if (isRecord(value)) {
    return Object.values(value).some((item) => containsHiddenTripValue(item, values))
  }
  return false
}

/**
 * The same value fingerprint for synthetic (smoke) events. `get_timeline` and
 * `where_at` exclude `:Synthetic` in their own queries, but a `query_graph`
 * caller writes the query, and `RETURN e.text` carries no label to filter on.
 * The server reads the synthetic nodes' properties and drops any row carrying
 * one of their values. A failed read fails the call (§7.3).
 */
export async function collectSyntheticValues(read: RunFn): Promise<HiddenTripValues> {
  return collectHiddenTripValues(await read('MATCH (e:Synthetic) RETURN properties(e) AS event'))
}

/**
 * Properties whose value a deleted event has in common with events that
 * remain: the session of its location stream, the kind of a workout, and on a
 * bot reply the question it answers and the times of the events around the gap
 * it asked about.
 */
const SHARED_VALUE_KEY_RE = /^(streamSessionId|activityType|replyTo|gapStart|gapEnd)$/

/**
 * The same value fingerprint for the deleted events that the graph still
 * holds. Values they share with other events stay out of it: one deleted fix
 * would otherwise take the rows of its whole stream along.
 */
export function collectDeletedEventValues(nodes: readonly DeletedNode[]): HiddenTripValues {
  return collectHiddenTripValues(
    nodes.map(({ properties }) =>
      Object.fromEntries(Object.entries(properties).filter(([key]) => !SHARED_VALUE_KEY_RE.test(key))),
    ),
  )
}

/** Drop rows carrying hidden-subgraph values — the whole row, never a husk. */
export function dropRowsWithHiddenValues<T>(rows: T[], values: HiddenTripValues): T[] {
  if (values.strings.size === 0 && values.numbers.size === 0) return rows
  return rows.filter((row) => !containsHiddenTripValue(row, values))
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
