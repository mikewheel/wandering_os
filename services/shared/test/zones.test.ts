import { describe, expect, it } from 'vitest'
import {
  zoneSchema,
  pointInZone,
  pointInAnyZone,
  zoneVerdict,
  type PrivacyZone,
} from '../src/index.js'

// West-End-style zone: 400 m default radius
const zone: PrivacyZone = {
  id: 'z1',
  name: 'home',
  center: { lat: 37.775, lon: -122.42 },
  radiusM: 400,
  kind: 'home',
}

describe('privacy zone schema (PRD §4.6)', () => {
  it('parses and defaults radius to 400 m', () => {
    const parsed = zoneSchema.parse({
      id: 'z2',
      name: 'SF hotel',
      center: { lat: 37.78, lon: -122.4 },
      kind: 'lodging',
    })
    expect(parsed.radiusM).toBe(400)
  })
  it('rejects unknown kinds and bad coords', () => {
    expect(() => zoneSchema.parse({ ...zone, kind: 'office' })).toThrow()
    expect(() => zoneSchema.parse({ ...zone, center: { lat: 91, lon: 0 } })).toThrow()
  })
})

describe('pointInZone — interior / boundary / exterior (PRD §15 scrubbing row)', () => {
  it('interior point is inside', () => {
    expect(pointInZone(37.7751, -122.4201, zone)).toBe(true)
  })
  it('boundary point (≈ radius) is inside — scrub errs private', () => {
    // ~400 m north of center: 400 / 111_195 ≈ 0.003597°
    expect(pointInZone(37.775 + 0.003597, -122.42, zone)).toBe(true)
  })
  it('exterior point is outside', () => {
    expect(pointInZone(37.782, -122.42, zone)).toBe(false)
  })
  it('pointInAnyZone scans the set', () => {
    expect(pointInAnyZone(37.7751, -122.4201, [zone])).toBe(true)
    expect(pointInAnyZone(0, 0, [zone])).toBe(false)
    expect(pointInAnyZone(37.7751, -122.4201, [])).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Polygon geofence zones + mask-to-point (July-4th route feature).
// A zone may carry a GeoJSON-style ring ([lon, lat] vertices) that refines the
// required bounding circle: old clients keep working off center/radiusM
// (over-drop, errs private); server layers use the precise polygon. A zone may
// also carry `maskTo` — instead of dropping in-zone data, exits relocate it to
// the mask point (West End → North Station commuter rail platform).
// ---------------------------------------------------------------------------

// Simplified West-End-shaped ring around center, [lon, lat] order, unclosed.
const westEnd: PrivacyZone = zoneSchema.parse({
  id: 'z-we',
  name: 'West End',
  kind: 'home',
  center: { lat: 42.365, lon: -71.0645 },
  radiusM: 800,
  polygon: [
    [-71.071, 42.3608],
    [-71.0672, 42.3689],
    [-71.063, 42.3697],
    [-71.058, 42.3655],
    [-71.0602, 42.3607],
  ],
  maskTo: { lat: 42.36664, lon: -71.06196, name: 'North Station commuter rail' },
})

const dropZone: PrivacyZone = zoneSchema.parse({
  id: 'z-drop',
  name: 'no-mask polygon',
  kind: 'lodging',
  center: { lat: 42.365, lon: -71.0645 },
  radiusM: 800,
  polygon: [
    [-71.071, 42.3608],
    [-71.0672, 42.3689],
    [-71.063, 42.3697],
    [-71.058, 42.3655],
    [-71.0602, 42.3607],
  ],
})

describe('polygon zones (geofence)', () => {
  it('parses a ring + maskTo and keeps the back-compat bounding circle', () => {
    expect(westEnd.polygon).toHaveLength(5)
    expect(westEnd.maskTo?.name).toBe('North Station commuter rail')
    expect(westEnd.radiusM).toBe(800)
  })
  it('rejects rings with fewer than 3 vertices or out-of-range coords', () => {
    expect(() =>
      zoneSchema.parse({ ...westEnd, polygon: [[-71.07, 42.36], [-71.06, 42.36]] }),
    ).toThrow()
    expect(() => zoneSchema.parse({ ...westEnd, polygon: [[-181, 42], [-71, 42], [-71, 43]] })).toThrow()
  })
  it('accepts a closed ring (first == last) too', () => {
    const ring = [...westEnd.polygon!, westEnd.polygon![0]!]
    const closed = zoneSchema.parse({ ...westEnd, polygon: ring })
    expect(pointInZone(42.3655, -71.0648, closed)).toBe(true)
  })
  it('polygon refines the circle: interior in, exterior out even when inside the circle', () => {
    // home in the West End
    expect(pointInZone(42.3655, -71.0648, westEnd)).toBe(true)
    // TD Garden-ish point just past the eastern edge: inside the 800 m circle,
    // outside the ring — the polygon must win
    expect(pointInZone(42.3663, -71.0571, westEnd)).toBe(false)
    // vertex sits on the boundary — errs private
    expect(pointInZone(42.3697, -71.063, westEnd)).toBe(true)
  })
})

describe('zoneVerdict — mask-to-point vs drop', () => {
  it('clear outside every zone', () => {
    expect(zoneVerdict(42.35, -71.05, [westEnd])).toEqual({ kind: 'clear' })
  })
  it('masks in-zone points to the maskTo target', () => {
    const v = zoneVerdict(42.3655, -71.0648, [westEnd])
    expect(v).toMatchObject({ kind: 'mask', lat: 42.36664, lon: -71.06196 })
  })
  it('drops in zones without maskTo — the gap is the feature', () => {
    expect(zoneVerdict(42.3655, -71.0648, [dropZone]).kind).toBe('drop')
  })
  it('drop wins over mask when zones overlap — errs private', () => {
    expect(zoneVerdict(42.3655, -71.0648, [westEnd, dropZone]).kind).toBe('drop')
  })
  it('the mask target itself is publishable even though it lies inside the zone', () => {
    // North Station platform is inside the West End ring by design — the decoy
    // point must never be re-scrubbed into oblivion
    expect(zoneVerdict(42.36664, -71.06196, [westEnd]).kind).toBe('clear')
    expect(pointInAnyZone(42.36664, -71.06196, [westEnd])).toBe(true)
  })
})
