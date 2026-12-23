import { describe, expect, it } from 'vitest'
import { haversineMeters, type PrivacyZone } from '@wos/shared'
import {
  collectDeletedEventValues,
  collectHiddenTripValues,
  collectSyntheticValues,
  containsHiddenTripRef,
  containsHiddenTripValue,
  containsZoneCoord,
  coordOf,
  dropHiddenTripRows,
  dropRowsWithHiddenValues,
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
  it('nulls zone-interior coords and strips device keys (S5: rows survive)', () => {
    const rows = [
      { eventId: 'a', ...EXTERIOR, batteryLevel: 0.4 },
      { eventId: 'b', ...INTERIOR },
      { eventId: 'c', text: 'no coords', idfv: 'X' },
    ]
    expect(scrubRows(rows, ZONES)).toEqual([
      { eventId: 'a', ...EXTERIOR },
      { eventId: 'b', lat: null, lon: null },
      { eventId: 'c', text: 'no coords' },
    ])
  })

  it('nulls nested zone coordinates (query_graph node rows) in place', () => {
    const rows = [{ g: { properties: INTERIOR } }, { g: { properties: EXTERIOR } }]
    expect(scrubRows(rows, ZONES)).toEqual([
      { g: { properties: { lat: null, lon: null } } },
      { g: { properties: EXTERIOR } },
    ])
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

  it('gives the decoy without the altitude and the accuracy of the real place', () => {
    const rows = [
      { eventId: 'a', ...INTERIOR, alt: 16.2, hAcc: 4.7 },
      { latitude: INTERIOR.lat, longitude: INTERIOR.lon, altitude: 16.2, horizontalAccuracy: 4.7 },
    ]
    expect(scrubRows(rows, MZ)).toEqual([
      { eventId: 'a', ...MASK, alt: null, hAcc: null },
      { latitude: MASK.lat, longitude: MASK.lon, altitude: null, horizontalAccuracy: null },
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

  it('an overlapping maskless zone wins: coords null, never the decoy', () => {
    // Strictest-first (drop beats mask): the point must NOT relocate to the
    // mask target; S5 keeps the row but the coordinate pair nulls out.
    const rows = [{ eventId: 'a', ...INTERIOR }]
    expect(scrubRows(rows, [MASK_ZONE, HOME])).toEqual([{ eventId: 'a', lat: null, lon: null }])
  })

  it('LineStrings substitute the mask position and collapse the masked run', () => {
    const pos = (p: { lat: number; lon: number }): [number, number] => [p.lon, p.lat]
    const nearCenter = { lat: 40.7002, lon: -74.0001 }
    const coords = [pos(EXTERIOR), pos(INTERIOR), pos(nearCenter), pos(EXTERIOR)]
    expect(scrubLineStringCoords(coords, MZ)).toEqual([pos(EXTERIOR), pos(MASK), pos(EXTERIOR)])
  })
})

describe('drop-zone rows keep their content, lose their coordinates (S5)', () => {
  // JULY4 S5 decision (keep the row, null the coordinates): see src/scrub.ts
  // and docs/JULY4-E2E-REPORT.md. Zone-interior coordinates still never survive.
  it('keeps text, nulls key-named coords', () => {
    const rows = [{ eventId: 'a', text: 'porch debrief', ...INTERIOR }]
    expect(scrubRows(rows, ZONES)).toEqual([
      { eventId: 'a', text: 'porch debrief', lat: null, lon: null },
    ])
  })

  it('nulls nested coords, keeps the row structure', () => {
    const rows = [{ g: { properties: { ...INTERIOR, kind: 'fix' } } }]
    expect(scrubRows(rows, ZONES)).toEqual([
      { g: { properties: { lat: null, lon: null, kind: 'fix' } } },
    ])
  })

  it('nulls legacy latitude/longitude keys too', () => {
    const rows = [{ id: 'b', latitude: INTERIOR.lat, longitude: INTERIOR.lon }]
    expect(scrubRows(rows, ZONES)).toEqual([{ id: 'b', latitude: null, longitude: null }])
  })

  it('nulls the altitude and the accuracy with the coordinates, and only there', () => {
    const measured = { alt: 16.2, hAcc: 4.7 }
    const rows = [{ g: { ...INTERIOR, ...measured } }, { g: { ...EXTERIOR, ...measured } }]
    expect(scrubRows(rows, ZONES)).toEqual([
      { g: { lat: null, lon: null, alt: null, hAcc: null } },
      { g: { ...EXTERIOR, ...measured } },
    ])
  })

  it('aliased anonymous pairs still drop the whole row — errs private', () => {
    const rows = [{ x: INTERIOR.lat, y: INTERIOR.lon, msg: 'caught' }]
    expect(scrubRows(rows, ZONES)).toEqual([])
  })

  it('nulls coords AND strips device keys on the same row', () => {
    const rows = [{ eventId: 'c', ...INTERIOR, idfv: 'X', batteryLevel: 0.5 }]
    expect(scrubRows(rows, ZONES)).toEqual([{ eventId: 'c', lat: null, lon: null }])
  })

  it('exterior rows pass through untouched (control)', () => {
    const rows = [{ eventId: 'd', text: 'fine', ...EXTERIOR }]
    expect(scrubRows(rows, ZONES)).toEqual(rows)
  })

  it('boundary counts as inside — coords null (errs private)', () => {
    const rows = [{ eventId: 'e', ...BOUNDARY }]
    expect(scrubRows(rows, [BOUNDARY_ZONE])).toEqual([{ eventId: 'e', lat: null, lon: null }])
  })
})

// ---------------------------------------------------------------------------
// Hidden-trip filter (UNPUBLISH plan step 4): the ledger visibility overlay
// reaches MCP through the same choke point as zones — rows referencing a
// hidden trip drop entirely, so a taken-down trip is indistinguishable from
// one that never existed. 100% branch coverage is CI-enforced here.
// ---------------------------------------------------------------------------

describe('stays at the edge of a zone', () => {
  // The app sends nothing from inside a zone, so a night in one is recorded at
  // the last fix outside it.
  const AT_DOOR = { lat: 40.7 + 430 / 111_195, lon: -74.0 }

  it('nulls the coordinates of a stay and keeps those of other events', () => {
    const rows = [
      { eventId: 's', type: 'stay', ...AT_DOOR },
      { eventId: 'n', type: 'note', ...AT_DOOR },
    ]
    expect(scrubRows(rows, ZONES)).toEqual([{ ...rows[0], lat: null, lon: null }, rows[1]])
  })

  it('finds a stay nested in a row', () => {
    const row = { event: { type: 'stay', ...AT_DOOR }, labels: ['Event', 'Stay'] }
    expect(scrubRows([row], ZONES)).toEqual([
      { event: { type: 'stay', lat: null, lon: null }, labels: ['Event', 'Stay'] },
    ])
    expect(containsZoneCoord(row, ZONES)).toBe(true)
  })

  it('moves a stay to the decoy of a mask zone', () => {
    const decoy = { lat: 40.71, lon: -74.01 }
    const [row] = scrubRows([{ type: 'stay', ...AT_DOOR }], [{ ...HOME, maskTo: decoy }])
    expect(row).toEqual({ type: 'stay', ...decoy })
  })

  it('applies a margin given by the caller to every row', () => {
    expect(scrubRows([AT_DOOR], ZONES)).toEqual([AT_DOOR])
    expect(scrubRows([AT_DOOR], ZONES, 100)).toEqual([{ lat: null, lon: null }])
    expect(scrubRows([{ x: AT_DOOR.lat, y: AT_DOOR.lon }], ZONES, 100)).toEqual([])
    expect(scrubRows([{ pair: [AT_DOOR.lat, AT_DOOR.lon] }], ZONES, 100)).toEqual([])
  })
})

describe('containsHiddenTripRef / dropHiddenTripRows (takedown overlay)', () => {
  const HIDDEN = new Set(['test-hidden-1'])

  it('drops a row whose tripId is hidden; keeps visible trips', () => {
    const rows = [
      { tripId: 'test-hidden-1', name: 'gone' },
      { tripId: 'test-visible', name: 'kept' },
    ]
    expect(dropHiddenTripRows(rows, HIDDEN)).toEqual([{ tripId: 'test-visible', name: 'kept' }])
  })

  it('catches hidden trip refs at any depth — nested objects and arrays', () => {
    expect(containsHiddenTripRef({ deep: { deeper: { tripId: 'test-hidden-1' } } }, HIDDEN)).toBe(true)
    expect(containsHiddenTripRef([['test-hidden-1']], HIDDEN)).toBe(true)
    expect(containsHiddenTripRef({ list: [{ id: 'x' }, 'test-hidden-1'] }, HIDDEN)).toBe(true)
  })

  it('errs private: ANY string equal to a hidden tripId marks the row (aliasing defense)', () => {
    // query_graph callers control column names — `RETURN t.tripId AS x`
    // must not slip past a key-name check.
    const rows = [{ x: 'test-hidden-1' }, { x: 'other' }]
    expect(dropHiddenTripRows(rows, HIDDEN)).toEqual([{ x: 'other' }])
  })

  it('counts a key made of a hidden tripId, `#` and more, such as a Day key', () => {
    // `MATCH (d:Day) RETURN d.key AS key, d.tz AS tz` carries the id inside the key
    expect(containsHiddenTripRef({ key: 'test-hidden-1#2026-07-10', tz: -240 }, HIDDEN)).toBe(true)
    expect(containsHiddenTripRef('test-visible#2026-07-10', HIDDEN)).toBe(false)
    expect(containsHiddenTripRef('#test-hidden-1', HIDDEN)).toBe(false)
    expect(containsHiddenTripRef('test-hidden-12', HIDDEN)).toBe(false)
  })

  it('leaves non-string primitives and clear rows alone', () => {
    expect(containsHiddenTripRef(42, HIDDEN)).toBe(false)
    expect(containsHiddenTripRef(null, HIDDEN)).toBe(false)
    expect(containsHiddenTripRef('test-visible', HIDDEN)).toBe(false)
    expect(containsHiddenTripRef({ a: [1, 2], b: { c: 'ok' } }, HIDDEN)).toBe(false)
  })

  it('an empty hidden set is a fast no-op that returns the rows untouched', () => {
    const rows = [{ tripId: 'test-hidden-1' }]
    expect(dropHiddenTripRows(rows, new Set())).toBe(rows)
  })
})

// ---------------------------------------------------------------------------
// Hidden-trip VALUE fingerprint: dropHiddenTripRows only bites when the hidden
// tripId string physically appears in a row — but query_graph callers control
// the projection (`MATCH (t:Trip) RETURN t.name` never returns the tripId).
// The fingerprint harvests the identifying values of the hidden subgraph and
// drops any row carrying one, so a taken-down trip stays indistinguishable
// from one that never existed even under tripId-less projections.
// 100% branch coverage is CI-enforced here.
// ---------------------------------------------------------------------------

describe('collectHiddenTripValues (harvest of the hidden subgraph)', () => {
  const HARVEST_ROWS = [
    {
      trip: {
        tripId: 'test-hidden-1',
        name: 'Secret honeymoon · Jul 2026',
        summary: null,
        startedAt: '2026-07-10T09:00:00.000Z',
        endedAt: null,
        status: 'archived', // low-entropy: must NOT enter the fingerprint
        tz: 'America/New_York', // low-entropy: must NOT enter
      },
      nodes: [
        {
          eventId: 'e-h1',
          type: 'note', // low-entropy: must NOT enter
          mime: 'image/jpeg', // low-entropy: must NOT enter
          text: 'hidden trip note',
          createdAt: '2026-07-10T12:00:00.000Z',
          t: 1783080000000,
          lat: 40.7,
          lon: -74,
          durationMin: 30, // number under a non-coordinate key: must NOT enter
          tzOffsetMin: -240, // low-entropy key: must NOT enter
        },
      ],
      dates: ['2026-07-10'], // array inherits its key — strings included
    },
  ]

  it('harvests identifying strings and t/lat/lon numbers, skipping low-entropy keys', () => {
    const values = collectHiddenTripValues(HARVEST_ROWS)
    expect(values.strings.has('Secret honeymoon · Jul 2026')).toBe(true)
    expect(values.strings.has('hidden trip note')).toBe(true)
    expect(values.strings.has('e-h1')).toBe(true)
    expect(values.strings.has('2026-07-10T09:00:00.000Z')).toBe(true)
    expect(values.strings.has('2026-07-10')).toBe(true)
    expect(values.strings.has('archived')).toBe(false) // or every archived trip drops
    expect(values.strings.has('note')).toBe(false)
    expect(values.strings.has('image/jpeg')).toBe(false)
    expect(values.strings.has('America/New_York')).toBe(false)
    expect(values.numbers.has(1783080000000)).toBe(true)
    expect(values.numbers.has(40.7)).toBe(true)
    expect(values.numbers.has(-74)).toBe(true)
    expect(values.numbers.has(30)).toBe(false) // durationMin collides with counts
    expect(values.numbers.has(-240)).toBe(false)
  })

  it('harvests a live status, which marks the trip in progress', () => {
    const values = collectHiddenTripValues([{ trip: { tripId: 'test-held-1', status: 'live' } }])
    expect(values.strings.has('live')).toBe(true)
  })

  it('harvests a covered day’s key and date, and leaves its offset out', () => {
    const values = collectHiddenTripValues([
      { days: [{ key: 'test-hidden-1#2026-07-10', date: '2026-07-10', tz: -240 }] },
    ])
    expect(values.strings.has('test-hidden-1#2026-07-10')).toBe(true)
    expect(values.strings.has('2026-07-10')).toBe(true)
    expect(values.numbers.has(-240)).toBe(false)
  })

  it('harvests the exact end of a hidden stay, an instant like t', () => {
    const values = collectHiddenTripValues([
      { stay: { eventId: 'e-h2', t: 1783080000000, endT: 1783081812000, durationMin: 30 } },
    ])
    expect(values.numbers.has(1783081812000)).toBe(true)
    expect(values.numbers.has(30)).toBe(false)
  })

  it('a top-level string without a key context is included (errs private)', () => {
    const values = collectHiddenTripValues(['bare-string'])
    expect(values.strings.has('bare-string')).toBe(true)
  })

  it('a number without an identifying key context is skipped (usability)', () => {
    const values = collectHiddenTripValues([7, { count: 7 }])
    expect(values.numbers.size).toBe(0)
  })

  it('ignores null, booleans, and empty shapes', () => {
    const values = collectHiddenTripValues([null, true, {}, []])
    expect(values.strings.size).toBe(0)
    expect(values.numbers.size).toBe(0)
  })
})

describe('containsHiddenTripValue / dropRowsWithHiddenValues', () => {
  const VALUES = {
    strings: new Set(['Secret honeymoon · Jul 2026', 'hidden trip note']),
    numbers: new Set([40.7, 1783080000000]),
  }

  it('drops rows carrying a hidden string, keeps clean rows', () => {
    const rows = [
      { name: 'Secret honeymoon · Jul 2026', startedAt: 'x' },
      { name: 'kept trip', startedAt: 'y' },
    ]
    expect(dropRowsWithHiddenValues(rows, VALUES)).toEqual([{ name: 'kept trip', startedAt: 'y' }])
  })

  it('drops rows carrying a hidden number even under aliased keys', () => {
    // `RETURN e.lat AS x` — no key names, no tripId, still the hidden fix
    const rows = [{ x: 40.7 }, { x: 41.2 }]
    expect(dropRowsWithHiddenValues(rows, VALUES)).toEqual([{ x: 41.2 }])
  })

  it('catches hidden values at any depth — nested records and arrays', () => {
    expect(containsHiddenTripValue({ deep: [{ text: 'hidden trip note' }] }, VALUES)).toBe(true)
    expect(containsHiddenTripValue([[1783080000000]], VALUES)).toBe(true)
  })

  it('non-matching primitives and shapes pass', () => {
    expect(containsHiddenTripValue('other', VALUES)).toBe(false)
    expect(containsHiddenTripValue(1.5, VALUES)).toBe(false)
    expect(containsHiddenTripValue(null, VALUES)).toBe(false)
    expect(containsHiddenTripValue(true, VALUES)).toBe(false)
    expect(containsHiddenTripValue({ a: [2], b: { c: 'ok' } }, VALUES)).toBe(false)
  })

  it('an empty fingerprint is a fast no-op that returns the rows untouched', () => {
    const rows = [{ name: 'Secret honeymoon · Jul 2026' }]
    expect(dropRowsWithHiddenValues(rows, { strings: new Set(), numbers: new Set() })).toBe(rows)
  })
})

describe('collectSyntheticValues', () => {
  const SMOKE = {
    event: {
      eventId: 'e-smoke',
      type: 'note', // low-entropy key: never collected
      text: 'wos smoke test — safe to delete',
      createdAt: '2026-07-06T12:00:00.000Z',
      t: 1783080000000,
      tzOffsetMin: -240, // low-entropy key: never collected
    },
  }

  it('reads the :Synthetic nodes and collects their identifying values', async () => {
    const calls: string[] = []
    const values = await collectSyntheticValues(async (cypher) => {
      calls.push(cypher)
      return [SMOKE]
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('(e:Synthetic)')
    expect([...values.strings].sort()).toEqual(
      ['2026-07-06T12:00:00.000Z', 'e-smoke', 'wos smoke test — safe to delete'].sort(),
    )
    expect([...values.numbers]).toEqual([1783080000000])
  })

  it('no synthetic nodes give an empty set of values', async () => {
    const values = await collectSyntheticValues(async () => [])
    expect(values.strings.size).toBe(0)
    expect(values.numbers.size).toBe(0)
  })

  it('a failed read fails the call', async () => {
    await expect(
      collectSyntheticValues(async () => {
        throw new Error('graph down')
      }),
    ).rejects.toThrow('graph down')
  })
})

describe('collectDeletedEventValues', () => {
  const SESSION = '0197d2a6-0000-4000-8000-000000000001'
  const QUESTION = '0197d2a6-0000-4000-8000-000000000002'
  const node = (properties: Record<string, unknown>) => ({
    eventId: properties.eventId as string,
    tripId: 'test-trip-1',
    properties,
  })
  const deletedFix = node({
    eventId: 'e-fix',
    type: 'location_stream',
    createdAt: '2026-08-20T15:02:00.000Z',
    t: 1787238120000,
    seq: '01J0000000000000000000000A',
    tzOffsetMin: -420,
    lat: 47.612,
    lon: -122.34,
    streamSessionId: SESSION,
  })
  const deletedReply = node({
    eventId: 'e-reply',
    type: 'bot_reply',
    text: 'It rained all day',
    replyTo: QUESTION,
    gapStart: '2026-08-20T10:00:00.000Z',
    gapEnd: '2026-08-20T14:00:00.000Z',
  })

  it('takes the values that tell a deleted event apart', () => {
    const values = collectDeletedEventValues([deletedFix, deletedReply])
    expect([...values.strings].sort()).toEqual([
      '01J0000000000000000000000A',
      '2026-08-20T15:02:00.000Z',
      'It rained all day',
      'e-fix',
      'e-reply',
    ])
    expect([...values.numbers].sort()).toEqual([-122.34, 1787238120000, 47.612])
  })

  it('keeps the events that share a value with a deleted one', () => {
    const kept = [
      // the next fix of the same stream
      { id: 'e-next-fix', session: SESSION, lat: 47.62, lon: -122.35 },
      // the question whose answer was deleted, and the event the reply's gap starts at
      { id: QUESTION, text: '@bot did it rain?' },
      { id: 'e-before-gap', createdAt: '2026-08-20T10:00:00.000Z' },
      // another run
      { id: 'e-run', kind: 'running' },
    ]
    const values = collectDeletedEventValues([
      deletedFix,
      deletedReply,
      node({ eventId: 'e-deleted-run', type: 'workout', activityType: 'running' }),
    ])
    expect(
      dropRowsWithHiddenValues([...kept, { id: 'e-fix' }, { lat: 47.612 }, { said: 'It rained all day' }], values),
    ).toEqual(kept)
  })

  it('has nothing to drop when nothing is deleted', () => {
    const rows = [{ x: 1 }]
    expect(dropRowsWithHiddenValues(rows, collectDeletedEventValues([]))).toBe(rows)
  })
})
