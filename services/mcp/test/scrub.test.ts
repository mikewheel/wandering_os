import { describe, expect, it } from 'vitest'
import { haversineMeters, type PrivacyZone } from '@wos/shared'
import {
  containsZoneCoord,
  coordOf,
  isDeviceKey,
  scrubLineStringCoords,
  scrubRows,
  stripDeviceKeys,
} from '../src/scrub.js'

/** Home zone: 400 m around a fixed point (PRD §4.6 default radius). */
const HOME: PrivacyZone = {
  id: 'z-home',
  name: 'home',
  center: { lat: 40.7, lon: -74.0 },
  radiusM: 400,
  kind: 'home',
}
const ZONES = [HOME]

const INTERIOR = { lat: 40.7, lon: -74.0 } // dead center
const EXTERIOR = { lat: 40.72, lon: -74.0 } // ~2.2 km north
// Boundary: a point whose haversine distance we *set* as the zone radius, so
// distance <= radiusM is exactly true — the boundary counts as inside.
const BOUNDARY = { lat: 40.7036, lon: -74.0 }
const BOUNDARY_ZONE: PrivacyZone = {
  ...HOME,
  id: 'z-boundary',
  radiusM: haversineMeters(BOUNDARY.lat, BOUNDARY.lon, HOME.center.lat, HOME.center.lon),
}

describe('isDeviceKey (§7.3b denylist)', () => {
  it.each(['idfv', 'IDFV', 'battery', 'batteryLevel', 'batteryState', 'thermalState', 'thermal', 'lowPowerMode', 'lowpowermode', 'systemVersion', 'model', 'MODEL'])(
    'matches %s',
    (key) => {
      expect(isDeviceKey(key)).toBe(true)
    },
  )

  it.each(['lat', 'lon', 'text', 'modelName', 'remodel', 'systemVersions2', 'abattery', 'mime'])(
    'does not match %s',
    (key) => {
      expect(isDeviceKey(key)).toBe(false)
    },
  )
})

describe('stripDeviceKeys', () => {
  it('strips denylisted keys at the top level', () => {
    expect(stripDeviceKeys({ idfv: 'X', text: 'keep' })).toEqual({ text: 'keep' })
  })

  it('strips nested keys and keeps structure', () => {
    expect(
      stripDeviceKeys({ event: { batteryLevel: 0.5, caption: 'sunset', deep: { thermalState: 'hot', ok: 1 } } }),
    ).toEqual({ event: { caption: 'sunset', deep: { ok: 1 } } })
  })

  it('recurses through arrays', () => {
    expect(stripDeviceKeys([{ model: 'iPhone', a: 1 }, 'str', 5])).toEqual([{ a: 1 }, 'str', 5])
  })

  it('passes primitives and null through untouched', () => {
    expect(stripDeviceKeys('battery')).toBe('battery') // values are fine — keys are the leak vector
    expect(stripDeviceKeys(42)).toBe(42)
    expect(stripDeviceKeys(null)).toBe(null)
    expect(stripDeviceKeys(undefined)).toBe(undefined)
  })
})

describe('coordOf', () => {
  it('reads canonical lat/lon', () => {
    expect(coordOf({ lat: 1, lon: 2 })).toEqual({ lat: 1, lon: 2 })
  })

  it('reads CoreLocation latitude/longitude fallbacks', () => {
    expect(coordOf({ latitude: 1, longitude: 2 })).toEqual({ lat: 1, lon: 2 })
    expect(coordOf({ lat: 1, longitude: 2 })).toEqual({ lat: 1, lon: 2 })
    expect(coordOf({ latitude: 1, lon: 2 })).toEqual({ lat: 1, lon: 2 })
  })

  it('treats lat/lon of 0 as real coordinates', () => {
    expect(coordOf({ lat: 0, lon: 0 })).toEqual({ lat: 0, lon: 0 })
  })

  it('returns null when either half is missing or non-numeric', () => {
    expect(coordOf({ lat: 1 })).toBeNull()
    expect(coordOf({ lon: 2 })).toBeNull()
    expect(coordOf({ lat: '1', lon: 2 })).toBeNull()
    expect(coordOf({ lat: 1, lon: '2' })).toBeNull()
    expect(coordOf({})).toBeNull()
  })

  it('returns null for non-records', () => {
    expect(coordOf(null)).toBeNull()
    expect(coordOf([1, 2])).toBeNull()
    expect(coordOf('40.7,-74')).toBeNull()
    expect(coordOf(7)).toBeNull()
  })
})

describe('containsZoneCoord (§7.3a)', () => {
  it('flags a row whose own coordinates are zone-interior', () => {
    expect(containsZoneCoord({ ...INTERIOR, text: 'hi' }, ZONES)).toBe(true)
  })

  it('flags the exact boundary — the scrub errs private', () => {
    expect(containsZoneCoord(BOUNDARY, [BOUNDARY_ZONE])).toBe(true)
  })

  it('passes exterior points', () => {
    expect(containsZoneCoord(EXTERIOR, ZONES)).toBe(false)
  })

  it('finds coordinates nested one level down', () => {
    expect(containsZoneCoord({ event: INTERIOR }, ZONES)).toBe(true)
    expect(containsZoneCoord({ event: EXTERIOR }, ZONES)).toBe(false)
  })

  it('finds coordinates inside arrays', () => {
    expect(containsZoneCoord({ points: [EXTERIOR, INTERIOR] }, ZONES)).toBe(true)
    expect(containsZoneCoord([{ g: INTERIOR }], ZONES)).toBe(true)
  })

  it('recurses beyond one level (spec floor; deeper is strictly safer)', () => {
    expect(containsZoneCoord({ a: { b: { c: INTERIOR } } }, ZONES)).toBe(true)
  })

  it('is false for rows without coordinates, primitives, and empty zones', () => {
    expect(containsZoneCoord({ text: 'note' }, ZONES)).toBe(false)
    expect(containsZoneCoord('string', ZONES)).toBe(false)
    expect(containsZoneCoord(null, ZONES)).toBe(false)
    expect(containsZoneCoord(INTERIOR, [])).toBe(false)
  })
})

describe('containsZoneCoord — aliasing defense (query_graph column renames)', () => {
  it('catches an aliased pair in the same object: RETURN g.lat AS x, g.lon AS y', () => {
    expect(containsZoneCoord({ x: INTERIOR.lat, y: INTERIOR.lon }, ZONES)).toBe(true)
  })
  it('catches a collected pair: collect([g.lat, g.lon])', () => {
    expect(containsZoneCoord({ pair: [INTERIOR.lat, INTERIOR.lon] }, ZONES)).toBe(true)
  })
  it('catches pairs separated by other fields in the same container', () => {
    expect(
      containsZoneCoord({ a: INTERIOR.lat, pad: 'text', n: 7, b: INTERIOR.lon }, ZONES),
    ).toBe(true)
  })
  it('catches reversed traversal order (lon listed before lat)', () => {
    expect(containsZoneCoord({ first: INTERIOR.lon, second: INTERIOR.lat }, ZONES)).toBe(true)
  })
  it('leaves benign numeric rows alone', () => {
    // (40.7, 74.0) has the wrong longitude sign; (74.0, …) is not a plausible lat pair for this zone
    expect(containsZoneCoord({ km: 40.7, count: 74.0 }, ZONES)).toBe(false)
    expect(containsZoneCoord({ dtSec: 300, n: 12 }, ZONES)).toBe(false)
    expect(containsZoneCoord({ big: 4070.5, other: -74.0 }, ZONES)).toBe(false)
  })
  it('exterior pairs under any alias pass', () => {
    expect(containsZoneCoord({ x: EXTERIOR.lat, y: EXTERIOR.lon }, ZONES)).toBe(false)
  })
})

describe('scrubRows', () => {
  it('drops zone-interior rows and strips device keys from survivors', () => {
    const rows = [
      { eventId: 'a', ...EXTERIOR, batteryLevel: 0.4 },
      { eventId: 'b', ...INTERIOR },
      { eventId: 'c', text: 'no coords', idfv: 'X' },
    ]
    expect(scrubRows(rows, ZONES)).toEqual([
      { eventId: 'a', ...EXTERIOR },
      { eventId: 'c', text: 'no coords' },
    ])
  })

  it('drops rows with nested zone coordinates (query_graph node rows)', () => {
    const rows = [{ g: { properties: INTERIOR } }, { g: { properties: EXTERIOR } }]
    expect(scrubRows(rows, ZONES)).toEqual([{ g: { properties: EXTERIOR } }])
  })

  it('returns everything (device-stripped) when there are no zones', () => {
    const rows = [{ ...INTERIOR, model: 'iPhone17,1' }]
    expect(scrubRows(rows, [])).toEqual([INTERIOR])
  })
})

describe('scrubLineStringCoords (§7.3c — the gap is the feature)', () => {
  // GeoJSON positions are [lon, lat]
  const pos = (p: { lat: number; lon: number }): [number, number] => [p.lon, p.lat]

  it('removes zone-interior positions and preserves order', () => {
    const coords = [pos(EXTERIOR), pos(INTERIOR), pos({ lat: 40.73, lon: -74.01 })]
    expect(scrubLineStringCoords(coords, ZONES)).toEqual([
      pos(EXTERIOR),
      pos({ lat: 40.73, lon: -74.01 }),
    ])
  })

  it('removes boundary positions', () => {
    expect(scrubLineStringCoords([pos(BOUNDARY)], [BOUNDARY_ZONE])).toEqual([])
  })

  it('keeps an all-exterior line intact', () => {
    const coords = [pos(EXTERIOR), pos({ lat: 40.75, lon: -74.02 })]
    expect(scrubLineStringCoords(coords, ZONES)).toEqual(coords)
  })

  it('handles the empty line', () => {
    expect(scrubLineStringCoords([], ZONES)).toEqual([])
  })
})

describe('mask-to-point zones (West End → North Station)', () => {
  const MASK = { lat: 40.7031, lon: -74.0 } // inside the zone, by design
  const MASK_ZONE: PrivacyZone = { ...HOME, id: 'z-mask', maskTo: MASK }
  const MZ = [MASK_ZONE]

  it('rewrites key-named coords to the mask target instead of dropping the row', () => {
    const rows = [
      { eventId: 'a', ...INTERIOR, text: 'laundry attempt' },
      { eventId: 'b', ...EXTERIOR, text: 'pier' },
    ]
    expect(scrubRows(rows, MZ)).toEqual([
      { eventId: 'a', ...MASK, text: 'laundry attempt' },
      { eventId: 'b', ...EXTERIOR, text: 'pier' },
    ])
  })

  it('rewrites nested and legacy latitude/longitude keys too', () => {
    const rows = [{ g: { properties: { latitude: INTERIOR.lat, longitude: INTERIOR.lon, kind: 'fix' } } }]
    expect(scrubRows(rows, MZ)).toEqual([
      { g: { properties: { latitude: MASK.lat, longitude: MASK.lon, kind: 'fix' } } },
    ])
  })

  it('still drops rows whose only zone evidence is an anonymous numeric pair — errs private', () => {
    // `RETURN g.lat AS x, g.lon AS y` cannot be safely rewritten, so it drops
    const rows = [{ x: INTERIOR.lat, y: INTERIOR.lon }]
    expect(scrubRows(rows, MZ)).toEqual([])
  })

  it('the mask target itself is never re-scrubbed', () => {
    const rows = [{ eventId: 'm', ...MASK }]
    expect(scrubRows(rows, MZ)).toEqual(rows)
  })

  it('masks coord objects nested inside arrays (collect() rows)', () => {
    const rows = [{ fixes: [{ ...INTERIOR }, { ...EXTERIOR }] }]
    expect(scrubRows(rows, MZ)).toEqual([{ fixes: [{ ...MASK }, { ...EXTERIOR }] }])
  })

  it('an overlapping maskless zone wins: the row drops', () => {
    const rows = [{ eventId: 'a', ...INTERIOR }]
    expect(scrubRows(rows, [MASK_ZONE, HOME])).toEqual([])
  })

  it('LineStrings substitute the mask position and collapse the masked run', () => {
    const pos = (p: { lat: number; lon: number }): [number, number] => [p.lon, p.lat]
    const nearCenter = { lat: 40.7002, lon: -74.0001 }
    const coords = [pos(EXTERIOR), pos(INTERIOR), pos(nearCenter), pos(EXTERIOR)]
    expect(scrubLineStringCoords(coords, MZ)).toEqual([pos(EXTERIOR), pos(MASK), pos(EXTERIOR)])
  })
})
