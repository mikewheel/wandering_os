import { describe, expect, it } from 'vitest'
import { zoneSchema, pointInZone, pointInAnyZone, type PrivacyZone } from '../src/index.js'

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
