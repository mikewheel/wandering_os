import { describe, expect, it } from 'vitest'
import { haversineMeters, type Envelope, type PrivacyZone } from '@wos/shared'
import { scrubTrackPoints, scrubEventCoords } from '../src/scrub.js'
import { buildPublishedTrip } from '../src/core.js'
import { buildSnapshotFromEnvelopes } from '../src/source.js'
import { round6 } from '../src/route.js'
import { at, eid, makeEnvelope, north } from './helpers.js'

/**
 * PRD §15 scrub row (non-negotiable): zone interior/boundary/exterior points
 * dropped/kept correctly in route + events; retroactive zones apply to
 * pre-zone fixes. The boundary counts as inside — the scrub errs private.
 */
const CENTER = { lat: 37.752, lon: -122.421 }
const zone: PrivacyZone = {
  id: 'z1',
  name: 'West End',
  center: CENTER,
  radiusM: 400,
  kind: 'home',
}

const pointAtMeters = (m: number) => ({ lat: north(CENTER.lat, m), lon: CENTER.lon })

describe('zone scrub primitives', () => {
  it('drops interior and boundary points, keeps exterior ones', () => {
    const interior = pointAtMeters(100)
    const nearBoundaryInside = pointAtMeters(399.999)
    const justOutside = pointAtMeters(400.5)
    const farOutside = pointAtMeters(1000)
    // sanity: the synthetic points sit where the test thinks they sit
    expect(haversineMeters(interior.lat, interior.lon, CENTER.lat, CENTER.lon)).toBeLessThan(400)
    expect(
      haversineMeters(justOutside.lat, justOutside.lon, CENTER.lat, CENTER.lon),
    ).toBeGreaterThan(400)

    const kept = scrubTrackPoints(
      [pointAtMeters(0), interior, nearBoundaryInside, justOutside, farOutside],
      [zone],
    )
    expect(kept).toEqual([justOutside, farOutside])
  })

  it('nulls in-zone event coords and passes through unknown coords', () => {
    const inside = pointAtMeters(50)
    const outside = pointAtMeters(600)
    expect(scrubEventCoords(inside.lat, inside.lon, [zone])).toBeNull()
    expect(scrubEventCoords(outside.lat, outside.lon, [zone])).toEqual(outside)
    expect(scrubEventCoords(null, null, [zone])).toBeNull()
    expect(scrubEventCoords(outside.lat, null, [zone])).toBeNull()
  })

  it('no zones → everything kept', () => {
    const points = [pointAtMeters(0), pointAtMeters(100)]
    expect(scrubTrackPoints(points, [])).toEqual(points)
  })
})

describe('mask-to-point zones (West End → North Station)', () => {
  const MASK = { lat: 37.7549, lon: -122.421 } // "the platform": inside the zone, by design
  const maskZone: PrivacyZone = { ...zone, id: 'z-mask', maskTo: MASK }
  const insideA = pointAtMeters(50)
  const insideB = pointAtMeters(120)
  const outside = pointAtMeters(900)

  it('relocates in-zone track points to the mask target instead of dropping', () => {
    const kept = scrubTrackPoints([outside, insideA, insideB], [maskZone])
    expect(kept).toEqual([outside, { ...insideA, ...MASK }, { ...insideB, ...MASK }])
  })

  it('collapses a masked run to one route point when asked', () => {
    const kept = scrubTrackPoints([outside, insideA, insideB, outside], [maskZone], {
      collapseMaskRuns: true,
    })
    expect(kept).toEqual([outside, { ...insideA, ...MASK }, outside])
  })

  it('event coords mask to the target, content untouched', () => {
    expect(scrubEventCoords(insideA.lat, insideA.lon, [maskZone])).toEqual(MASK)
    expect(scrubEventCoords(outside.lat, outside.lon, [maskZone])).toEqual(outside)
  })

  it('the mask target itself survives even though it is inside the zone', () => {
    expect(scrubTrackPoints([{ ...MASK }], [maskZone])).toEqual([{ ...MASK }])
  })

  it('an overlapping maskless zone still drops — errs private', () => {
    expect(scrubTrackPoints([insideA], [maskZone, zone])).toEqual([])
    expect(scrubEventCoords(insideA.lat, insideA.lon, [maskZone, zone])).toBeNull()
  })
})

describe('zone scrub through the publisher core (route + stays + events)', () => {
  const trip = 'test-scrub-1'
  const inside = pointAtMeters(50)
  const outsideA = pointAtMeters(700)
  const outsideB = pointAtMeters(900)

  // The in-zone fixes were captured BEFORE the zone existed (retroactive rule,
  // PRD §4.6): the scrub is time-blind by construction — server layers always
  // use the server zone list at publish time.
  const envelopes = [
    makeEnvelope({ eventId: eid(1), type: 'trip_start', tripId: trip, text: 'Scrub · Jun 2026', createdAt: at(0) }),
    makeEnvelope({ eventId: eid(2), type: 'location_stream', tripId: trip, createdAt: at(60), meta: outsideA }),
    makeEnvelope({ eventId: eid(3), type: 'location_stream', tripId: trip, createdAt: at(120), meta: inside }),
    makeEnvelope({ eventId: eid(4), type: 'location_stream', tripId: trip, createdAt: at(180), meta: outsideB }),
    // a note captured inside the zone: content survives, coordinates never do
    makeEnvelope({ eventId: eid(5), type: 'note', tripId: trip, text: 'home again', createdAt: at(125), meta: inside }),
    // a note outside keeps its coords
    makeEnvelope({ eventId: eid(6), type: 'note', tripId: trip, text: 'pier', createdAt: at(185), meta: outsideB }),
    // stays: one in-zone (dropped), one out (kept)
    makeEnvelope({ eventId: eid(7), type: 'stay', tripId: trip, createdAt: at(240), meta: { ...inside, durationMin: 30 } }),
    makeEnvelope({ eventId: eid(8), type: 'stay', tripId: trip, createdAt: at(300), meta: { ...outsideA, durationMin: 15 } }),
    makeEnvelope({ eventId: eid(9), type: 'trip_end', tripId: trip, createdAt: at(360) }),
  ]

  it('route gaps over the zone; events and stays are scrubbed too', async () => {
    const snapshot = buildSnapshotFromEnvelopes(trip, envelopes)
    const { data, live } = await buildPublishedTrip(snapshot, [zone], async () => null)

    // Route: interior fix dropped — the gap is the feature. The in-zone note
    // (a :Geo) is dropped from the track as well.
    const routeLats = data.route.coordinates.map(([, lat]) => lat)
    expect(routeLats).not.toContain(round6(inside.lat))
    expect(data.route.coordinates).toHaveLength(3) // outsideA, outsideB, note eid(6)

    const byId = new Map(data.events.map((e) => [e.id, e]))
    expect(byId.get(eid(5))?.text).toBe('home again')
    expect(byId.get(eid(5))?.coords).toBeNull()
    expect(byId.get(eid(6))?.coords?.[1]).toBeCloseTo(outsideB.lat, 6)

    expect(data.stays).toHaveLength(1)
    expect(data.stays[0]?.coords[1]).toBeCloseTo(outsideA.lat, 6)
    expect(data.stays[0]?.durationMin).toBe(15)

    // No in-zone latitude anywhere in the published document, at the six
    // decimals the document is written with (belt and braces)
    const text = JSON.stringify({ data, live })
    expect(text).not.toContain(String(round6(inside.lat)))
  })

  it('trip_start/trip_end that anchor to an in-zone fix publish with null coords', async () => {
    const snapshot = buildSnapshotFromEnvelopes(trip, envelopes)
    const { data } = await buildPublishedTrip(snapshot, [zone], async () => null)
    const start = data.events.find((e) => e.type === 'trip_start')
    // trip_start (t=0) anchors to the nearest fix (outsideA at 60 s) → kept
    expect(start?.coords?.[1]).toBeCloseTo(outsideA.lat, 6)
  })
})

describe('geotagged content events through the scrub ("Include Location" captures)', () => {
  const trip = 'test-scrub-geotag-1'
  const inside = pointAtMeters(50)
  const outside = pointAtMeters(700)
  const MASK = { lat: 37.7549, lon: -122.421 }
  const maskZone: PrivacyZone = { ...zone, id: 'z-mask-geotag', maskTo: MASK }
  // The app merges LocationService.metadata keys (CoreLocation spellings) into
  // the form's own meta; geoOf reads both spellings, so the whole scrub path
  // must too.
  const appGeotag = (p: { lat: number; lon: number }) => ({
    latitude: p.lat,
    longitude: p.lon,
    horizontalAccuracy: 5,
  })

  const envelopes = [
    makeEnvelope({ eventId: eid(21), type: 'trip_start', tripId: trip, text: 'Geotag · Jul 2026', createdAt: at(0) }),
    makeEnvelope({
      eventId: eid(22), type: 'note', tripId: trip, text: 'in the flat', createdAt: at(60),
      meta: { characterCount: 11, ...appGeotag(inside) },
    }),
    makeEnvelope({
      eventId: eid(23), type: 'photo', tripId: trip, createdAt: at(120),
      meta: { width: 100, height: 100, ...appGeotag(outside) },
    }),
    makeEnvelope({ eventId: eid(24), type: 'trip_end', tripId: trip, createdAt: at(180) }),
  ]

  it('drop zone: the in-zone note publishes, its coords do not; the outside photo keeps its own', async () => {
    const snapshot = buildSnapshotFromEnvelopes(trip, envelopes)
    const { data, live } = await buildPublishedTrip(snapshot, [zone], async () => null)

    const byId = new Map(data.events.map((e) => [e.id, e]))
    expect(byId.get(eid(22))?.text).toBe('in the flat')
    expect(byId.get(eid(22))?.coords).toBeNull()
    expect(byId.get(eid(23))?.coords?.[1]).toBeCloseTo(outside.lat, 6)

    // the in-zone geotag never reaches the route either
    const routeLats = data.route.coordinates.map(([, lat]) => lat)
    expect(routeLats).not.toContain(round6(inside.lat))
    expect(JSON.stringify({ data, live })).not.toContain(String(round6(inside.lat)))
  })

  it('mask zone: the in-zone note publishes with coords relocated to the decoy', async () => {
    const snapshot = buildSnapshotFromEnvelopes(trip, envelopes)
    const { data } = await buildPublishedTrip(snapshot, [maskZone], async () => null)

    const note = data.events.find((e) => e.id === eid(22))
    expect(note?.text).toBe('in the flat')
    expect(note?.coords).toEqual([MASK.lon, MASK.lat])
    expect(JSON.stringify(data)).not.toContain(String(round6(inside.lat)))
  })
})

describe('the mark of a place from the route, through the scrub', () => {
  // The first fix lies in the zone and the second outside it. Each note
  // borrows the place of the fix ten seconds before it.
  const trip = 'test-scrub-lent-place'
  const inside = pointAtMeters(50)
  const outside = pointAtMeters(900)
  const MASK = { lat: 37.7549, lon: -122.421 }
  const envelopes = [
    makeEnvelope({ eventId: eid(61), type: 'location_stream', tripId: trip, createdAt: at(0), meta: inside }),
    makeEnvelope({ eventId: eid(62), type: 'note', tripId: trip, text: 'by the fix inside', createdAt: at(10) }),
    makeEnvelope({ eventId: eid(63), type: 'photo', tripId: trip, text: 'geotagged inside', createdAt: at(20), meta: inside }),
    makeEnvelope({ eventId: eid(64), type: 'location_stream', tripId: trip, createdAt: at(600), meta: outside }),
    makeEnvelope({ eventId: eid(65), type: 'note', tripId: trip, text: 'by the fix outside', createdAt: at(610) }),
  ]
  const placesWith = async (zones: PrivacyZone[]) => {
    const snapshot = buildSnapshotFromEnvelopes(trip, envelopes)
    const { data } = await buildPublishedTrip(snapshot, zones, async () => null)
    return data.events.map(({ text, coords, ...rest }) => [text, coords, 'coordsFrom' in rest])
  }
  const lonLat = (p: { lat: number; lon: number }) => [round6(p.lon), round6(p.lat)]

  it('drop zone: a dropped place leaves no mark, borrowed or not', async () => {
    expect(await placesWith([zone])).toEqual([
      ['by the fix inside', null, false],
      ['geotagged inside', null, false],
      ['by the fix outside', lonLat(outside), true],
    ])
  })

  it('mask zone: the decoy of a borrowed place keeps the mark, and that of an own place has none', async () => {
    expect(await placesWith([{ ...zone, id: 'z-mask-lent', maskTo: MASK }])).toEqual([
      ['by the fix inside', lonLat(MASK), true],
      ['geotagged inside', lonLat(MASK), false],
      ['by the fix outside', lonLat(outside), true],
    ])
  })
})

describe('stays at the edge of a zone', () => {
  // The app sends nothing from inside a zone, so a night in one is recorded at
  // the last fix outside it.
  const trip = 'test-scrub-edge-stay'
  const atHotelDoor = pointAtMeters(430)
  const acrossTown = pointAtMeters(1500)
  const stay = (n: number, p: { lat: number; lon: number }) =>
    makeEnvelope({
      eventId: eid(n), type: 'stay', tripId: trip, createdAt: at(60 * n),
      meta: { ...p, start: at(60 * n), end: at(60 * n + 3600), durationMin: 60 },
    })
  const envelopes = [
    makeEnvelope({ eventId: eid(31), type: 'trip_start', tripId: trip, text: 'Edge', createdAt: at(0) }),
    makeEnvelope({ eventId: eid(32), type: 'note', tripId: trip, text: 'by the door', createdAt: at(30), meta: atHotelDoor }),
    stay(33, atHotelDoor),
    stay(34, acrossTown),
  ]

  it('drop zone: the stay is left out, and other events there keep their place', async () => {
    const snapshot = buildSnapshotFromEnvelopes(trip, envelopes)
    expect(snapshot.stays).toHaveLength(2)
    const { data } = await buildPublishedTrip(snapshot, [zone], async () => null)
    expect(data.stays).toHaveLength(1)
    expect(data.stays[0]!.coords[1]).toBeCloseTo(acrossTown.lat, 6)
    expect(data.events.find((e) => e.id === eid(32))?.coords?.[1]).toBeCloseTo(atHotelDoor.lat, 6)
  })

  it('mask zone: the stay moves to the decoy', async () => {
    const MASK = { lat: 37.7549, lon: -122.421 }
    const snapshot = buildSnapshotFromEnvelopes(trip, envelopes)
    const { data } = await buildPublishedTrip(snapshot, [{ ...zone, maskTo: MASK }], async () => null)
    expect(data.stays.map((s) => s.coords)).toContainEqual([MASK.lon, MASK.lat])
    expect(data.stays).toHaveLength(2)
  })
})

describe('a place set by an edit, through the scrub', () => {
  // Every exit applies the zones to the place an edit set, as to a captured one.
  const trip = 'test-scrub-edited-place'
  const inside = pointAtMeters(60)
  const outside = pointAtMeters(800)
  const farOutside = pointAtMeters(1200)
  const MASK = { lat: 37.7549, lon: -122.421 }
  const zones: [string, PrivacyZone][] = [
    ['drop zone', zone],
    ['mask zone', { ...zone, id: 'z-mask-edit', maskTo: MASK }],
  ]
  type Meta = Envelope['meta']
  const captured = (place: { note: Meta; photo: Meta; fix: Meta }) => [
    makeEnvelope({ eventId: eid(41), type: 'trip_start', tripId: trip, text: 'Edited', createdAt: at(0) }),
    makeEnvelope({ eventId: eid(42), type: 'location_stream', tripId: trip, createdAt: at(60), meta: farOutside }),
    makeEnvelope({ eventId: eid(43), type: 'note', tripId: trip, text: 'by the window', createdAt: at(120), meta: place.note }),
    makeEnvelope({ eventId: eid(44), type: 'photo', tripId: trip, text: 'the stairs', createdAt: at(180), meta: place.photo }),
    makeEnvelope({ eventId: eid(45), type: 'location', tripId: trip, createdAt: at(240), meta: place.fix }),
    makeEnvelope({ eventId: eid(46), type: 'trip_end', tripId: trip, createdAt: at(300) }),
  ]
  const edit = (n: number, target: number, place: { lat: number; lon: number }) =>
    makeEnvelope({
      eventId: eid(n), type: 'event_edit', tripId: trip, text: null, createdAt: at(400),
      meta: { targetEventId: eid(target), place },
    })
  // captured outside the zone or without a place, then placed inside it by hand
  const edited = [
    ...captured({ note: outside, photo: {}, fix: outside }),
    edit(47, 43, inside),
    edit(48, 44, inside),
    edit(49, 45, inside),
  ]

  it.each(zones)('%s: the page equals one captured at the edited places', async (_, z) => {
    const page = async (all: typeof edited) =>
      (await buildPublishedTrip(buildSnapshotFromEnvelopes(trip, all), [z], async () => null)).data
    const fromEdits = await page(edited)
    expect(fromEdits).toEqual(await page(captured({ note: inside, photo: inside, fix: inside })))
    expect(JSON.stringify(fromEdits)).not.toContain(String(round6(inside.lat)))
    const coords = fromEdits.events.filter((e) => [eid(43), eid(44)].includes(e.id)).map((e) => e.coords)
    expect(coords).toEqual(z.maskTo ? [[MASK.lon, MASK.lat], [MASK.lon, MASK.lat]] : [null, null])
    const far = [round6(farOutside.lon), round6(farOutside.lat)]
    expect(fromEdits.route.coordinates).toEqual(z.maskTo ? [far, [MASK.lon, MASK.lat]] : [far])
  })
})
