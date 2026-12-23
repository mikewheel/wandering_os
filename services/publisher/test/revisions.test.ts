import { describe, expect, it } from 'vitest'
import {
  createMemoryRevisionStore,
  geoOf,
  haversineMeters,
  type Capture,
  type Envelope,
  type EventRevision,
  type RevisionStore,
} from '@wos/shared'
import { publishAtlasStrays } from '../src/atlas.js'
import { publishTrip, type PublishPorts } from '../src/core.js'
import {
  buildSnapshotFromEnvelopes,
  createArchiveTripSource,
  stayOf,
  strayEventsFromEnvelopes,
  type SnapshotStay,
  type TripSnapshot,
} from '../src/source.js'
import { buildWithRevisions } from '../src/revisions.js'
import { atlasSchema, dataJsonSchema } from '../src/schema.js'
import { at, eid, makeEnvelope, memoryWebWriter, type MemoryWebWriter } from './helpers.js'

const TRIP = 'test-revised-trip'

const seed = (): Envelope[] => [
  makeEnvelope({ eventId: eid(1), type: 'trip_start', tripId: TRIP, text: 'Maine', createdAt: at(0) }),
  makeEnvelope({ eventId: eid(2), type: 'location', tripId: TRIP, createdAt: at(60), meta: { lat: 44.31, lon: -68.2 } }),
  makeEnvelope({ eventId: eid(3), type: 'note', tripId: TRIP, text: 'borrowed place', createdAt: at(70) }),
  makeEnvelope({ eventId: eid(4), type: 'photo', tripId: TRIP, text: 'gull', createdAt: at(80), meta: { s3Key: 'assets/p.jpg' } }),
  makeEnvelope({ eventId: eid(5), type: 'location', tripId: TRIP, createdAt: at(240), meta: { lat: 44.33, lon: -68.25 } }),
  makeEnvelope({ eventId: eid(6), type: 'location', tripId: TRIP, createdAt: at(300), meta: { lat: 44.34, lon: -68.26 } }),
  makeEnvelope({ eventId: eid(7), type: 'trip_summary', tripId: TRIP, text: 'Good trip', createdAt: at(400) }),
]
const del = (target: string, tripId: string | null = TRIP) =>
  makeEnvelope({ eventId: eid(900 + Number(target.slice(-3))), type: 'event_delete', tripId, createdAt: at(1000), meta: { targetEventId: target } })
const edit = (target: string, text: string, tripId: string | null = TRIP) =>
  makeEnvelope({ eventId: eid(800 + Number(target.slice(-3))), type: 'event_edit', tripId, text, createdAt: at(1000), meta: { targetEventId: target } })
type Place = { lat: number; lon: number } // a type alias, assignable to Envelope['meta']
/** An edit that leaves the text and gives the target a new time, a new place, or both. */
const move = (
  target: string,
  change: { newCreatedAt?: string; place?: Place | null },
  tripId: string | null = TRIP,
) =>
  makeEnvelope({ eventId: eid(700 + Number(target.slice(-3))), type: 'event_edit', tripId, text: null, createdAt: at(1000), meta: { targetEventId: target, ...change } })
/** The archive source over these envelopes, stored as the archiver stores them. */
const archiveOf = (all: Envelope[]) => {
  const files = new Map(all.map((env) => [`events/${env.eventId}/event.json`, JSON.stringify(env)]))
  return createArchiveTripSource({
    async *listEventKeys() {
      yield* files.keys()
    },
    get: async (key) => files.get(key)!,
  })
}

const portsFor = (
  writer: MemoryWebWriter,
  snapshot: TripSnapshot,
  revisions: RevisionStore,
  over: Partial<PublishPorts> = {},
): PublishPorts => ({
  source: { load: async () => snapshot },
  loadZones: async () => [],
  loadRevisions: (tripId) => revisions.list(tripId),
  assets: {
    async publishPhoto(pageDir, id) {
      writer.files.set(`${pageDir}/assets/${id}.jpg`, 'jpeg')
      writer.files.set(`${pageDir}/assets/${id}.thumb.jpg`, 'jpeg')
      return { src: `assets/${id}.jpg`, thumb: `assets/${id}.thumb.jpg`, w: 10, h: 10 }
    },
  },
  writer,
  ...over,
})

const pageOf = (writer: MemoryWebWriter) =>
  dataJsonSchema.parse(writer.files.get(`trips/${TRIP}/data.json`))

/** What the graph returns before the graph-writer has handled the revisions. */
const staleSnapshot = () => buildSnapshotFromEnvelopes(TRIP, seed())

describe('edits and deletes on a published trip', () => {
  it('hides a deleted event while the graph still has it', async () => {
    const writer = memoryWebWriter()
    const revisions = createMemoryRevisionStore()
    await publishTrip(TRIP, portsFor(writer, staleSnapshot(), revisions))
    expect(writer.files.has(`trips/${TRIP}/assets/${eid(4)}.jpg`)).toBe(true)

    await revisions.record(del(eid(4)))
    await publishTrip(TRIP, portsFor(writer, staleSnapshot(), revisions))

    const page = pageOf(writer)
    expect(page.events.map((event) => event.id)).not.toContain(eid(4))
    expect(page.trip.stats.events).toBe(seed().length - 1)
    expect([...writer.files.keys()].filter((key) => key.includes(eid(4)))).toEqual([])
  })

  it('takes a deleted fix off the route and moves what borrowed its place', async () => {
    const writer = memoryWebWriter()
    const revisions = createMemoryRevisionStore()
    await revisions.record(del(eid(2)))
    await publishTrip(TRIP, portsFor(writer, staleSnapshot(), revisions))

    const page = pageOf(writer)
    expect(JSON.stringify(page)).not.toContain('44.31')
    expect(page.route.coordinates).toEqual([[-68.25, 44.33], [-68.26, 44.34]])
    // the next fix lends its place, and the mark stays
    expect(page.events.find((event) => event.id === eid(3))).toMatchObject({
      coords: [-68.25, 44.33],
      coordsFrom: 'route',
    })
    expect(page.trip.stats.km).toBe(
      Math.round(haversineMeters(44.33, -68.25, 44.34, -68.26) / 100) / 10,
    )
  })

  it('leaves no place and no mark once every fix near an event is deleted', async () => {
    const writer = memoryWebWriter()
    const revisions = createMemoryRevisionStore()
    for (const fix of [eid(2), eid(5), eid(6)]) await revisions.record(del(fix))
    await publishTrip(TRIP, portsFor(writer, staleSnapshot(), revisions))

    const note = pageOf(writer).events.find((event) => event.id === eid(3))!
    expect(note.coords).toBeNull()
    expect(note).not.toHaveProperty('coordsFrom')
  })

  it('puts an event at the time and place of an edit that the graph lacks', async () => {
    const writer = memoryWebWriter()
    const revisions = createMemoryRevisionStore()
    await revisions.record(
      move(eid(4), { newCreatedAt: at(270), place: { lat: 44.335, lon: -68.24 } }),
    )
    await publishTrip(TRIP, portsFor(writer, staleSnapshot(), revisions))

    const page = pageOf(writer)
    expect(page.events.map((event) => [event.id, event.t])).toEqual([
      [eid(1), at(0)],
      [eid(3), at(70)],
      [eid(4), at(270)],
      [eid(7), at(400)],
    ])
    const photo = page.events.find((event) => event.id === eid(4))!
    expect(photo.coords).toEqual([-68.24, 44.335])
    expect(photo).not.toHaveProperty('coordsFrom')
    // the route passes it between the fixes of 240 s and 300 s
    expect(page.route.coordinates).toEqual([
      [-68.2, 44.31], [-68.25, 44.33], [-68.24, 44.335], [-68.26, 44.34],
    ])
  })

  it('takes a removed place off the page and the route while the graph still has it', async () => {
    const writer = memoryWebWriter()
    const revisions = createMemoryRevisionStore()
    const placed = move(eid(4), { place: { lat: 44.335, lon: -68.24 } })
    await revisions.record(move(eid(4), { place: null }))
    await publishTrip(
      TRIP,
      portsFor(writer, buildSnapshotFromEnvelopes(TRIP, [...seed(), placed]), revisions),
    )

    const page = pageOf(writer)
    expect(JSON.stringify(page)).not.toContain('44.335')
    expect(page.events.find((event) => event.id === eid(4))).toMatchObject({
      coords: [-68.2, 44.31],
      coordsFrom: 'route',
    })
  })

  it('leaves a photo at its own place when it was stored between the reads of the route and the events', async () => {
    const writer = memoryWebWriter()
    const revisions = createMemoryRevisionStore()
    const photo = makeEnvelope({
      eventId: eid(9), type: 'photo', tripId: TRIP, createdAt: at(250), meta: { lat: 44.5, lon: -68.4 },
    })
    const stored = buildSnapshotFromEnvelopes(TRIP, [...seed(), photo])
    const read = { ...stored, track: stored.track.filter((fix) => fix.id !== eid(9)) }
    await revisions.record(move(eid(3), { newCreatedAt: at(90) }))
    await publishTrip(TRIP, portsFor(writer, read, revisions))

    const shown = pageOf(writer).events.find((event) => event.id === eid(9))!
    expect(shown.coords).toEqual([-68.4, 44.5])
    expect(shown).not.toHaveProperty('coordsFrom')
  })

  it('applies text edits, the trip name and the summary', async () => {
    const writer = memoryWebWriter()
    const revisions = createMemoryRevisionStore()
    for (const env of [edit(eid(1), 'Acadia'), edit(eid(3), 'fixed'), edit(eid(7), 'Great trip')]) {
      await revisions.record(env)
    }
    await publishTrip(TRIP, portsFor(writer, staleSnapshot(), revisions))
    const page = pageOf(writer)
    expect(page.trip).toMatchObject({ name: 'Acadia', summary: 'Great trip' })
    expect(page.events.find((event) => event.id === eid(3))!.text).toBe('fixed')
    expect(writer.files.get('trips/index.json')).toMatchObject({ trips: [{ name: 'Acadia' }] })
  })

  it('a delete that lands during a slow build wins', async () => {
    const writer = memoryWebWriter()
    const revisions = createMemoryRevisionStore()
    let encodes = 0
    const ports = portsFor(writer, staleSnapshot(), revisions)
    await publishTrip(TRIP, {
      ...ports,
      assets: {
        async publishPhoto(pageDir, id, key) {
          encodes += 1
          await revisions.record(del(eid(3)))
          return ports.assets.publishPhoto(pageDir, id, key)
        },
      },
    })
    expect(JSON.stringify(writer.puts)).not.toContain('borrowed place')
    expect(encodes).toBe(1)
  })

  it('a move that lands during a slow build restarts it from a fresh snapshot', async () => {
    const writer = memoryWebWriter()
    const revisions = createMemoryRevisionStore()
    const place = { lat: 44.32, lon: -68.22 }
    const photoMove = move(eid(4), { newCreatedAt: at(30), place })
    // the graph before the graph-writer has moved the photo, then after
    let graph = staleSnapshot()
    let loads = 0
    const ports = portsFor(writer, graph, revisions)
    await publishTrip(TRIP, {
      ...ports,
      source: {
        load: async () => {
          loads += 1
          return graph
        },
      },
      assets: {
        async publishPhoto(pageDir, id, key) {
          if (loads === 1) {
            await revisions.record(photoMove)
            graph = buildSnapshotFromEnvelopes(TRIP, [...seed(), photoMove])
          }
          return ports.assets.publishPhoto(pageDir, id, key)
        },
      },
    })
    expect(loads).toBe(2)
    const page = pageOf(writer)
    expect(page.events.map((event) => event.id)).toEqual([eid(1), eid(4), eid(3), eid(7)])
    expect(page.events.find((event) => event.id === eid(4))).toMatchObject({
      t: at(30),
      coords: [place.lon, place.lat],
    })
    // a place set by hand joins the route
    expect(page.route.coordinates[0]).toEqual([place.lon, place.lat])
  })

  it('the archive alone gives the page of the trip captured at the new times and places', async () => {
    const photoPlace = { lat: 44.32, lon: -68.22 }
    const fixPlace = { lat: 44.335, lon: -68.255 }
    const publish = async (all: Envelope[]) => {
      const writer = memoryWebWriter()
      const snapshot = await archiveOf(all).load(TRIP)
      await publishTrip(TRIP, portsFor(writer, snapshot, createMemoryRevisionStore()))
      return pageOf(writer)
    }
    const edited = await publish([
      ...seed(),
      move(eid(4), { newCreatedAt: at(30), place: photoPlace }),
      move(eid(5), { place: fixPlace }),
      move(eid(3), { newCreatedAt: at(250) }),
    ])
    const captured = await publish(
      seed().map((env) => {
        if (env.eventId === eid(4)) return { ...env, createdAt: at(30), meta: { ...env.meta, ...photoPlace } }
        if (env.eventId === eid(5)) return { ...env, meta: fixPlace }
        if (env.eventId === eid(3)) return { ...env, createdAt: at(250) }
        return env
      }),
    )
    expect(edited).toEqual(captured)
    expect(edited.events.map((event) => event.id)).toEqual([eid(1), eid(4), eid(3), eid(7)])
  })

  it('refuses to publish when the revisions cannot be read', async () => {
    const writer = memoryWebWriter()
    const ports = portsFor(writer, staleSnapshot(), createMemoryRevisionStore(), {
      loadRevisions: async () => {
        throw new Error('throttled')
      },
    })
    await expect(publishTrip(TRIP, ports)).rejects.toThrow('throttled')
    expect(writer.puts).toHaveLength(0)
  })

  it('gives up instead of publishing when revisions keep changing', async () => {
    const writer = memoryWebWriter()
    let n = 0
    const ports = portsFor(writer, staleSnapshot(), createMemoryRevisionStore(), {
      loadRevisions: async () =>
        new Map<string, EventRevision>([[eid(3), { deleted: false, text: `v${(n += 1)}` }]]),
    })
    await expect(publishTrip(TRIP, ports)).rejects.toThrow(/revisions kept changing/)
    expect(writer.puts).toHaveLength(0)
  })

  it('the archive alone gives the same page', async () => {
    const changed = [...seed(), del(eid(4)), edit(eid(3), 'fixed')]
    const files = new Map(changed.map((env) => [`events/${env.eventId}/event.json`, JSON.stringify(env)]))
    const source = createArchiveTripSource({
      async *listEventKeys() {
        yield* files.keys()
      },
      get: async (key) => files.get(key)!,
    })
    const snapshot = await source.load(TRIP)
    expect(snapshot.events.map((event) => [event.id, event.text])).toEqual([
      [eid(1), 'Maine'],
      [eid(3), 'fixed'],
      [eid(7), 'Good trip'],
    ])
    expect(snapshot.totalEvents).toBe(seed().length - 1)
  })
})

describe('a bot reply to a deleted question', () => {
  // the photo asks @bot, and the reply comes ten minutes later
  const asked = (): Envelope[] => [
    ...seed().map((env) => (env.eventId === eid(4) ? { ...env, text: '@bot what bird is this?' } : env)),
    makeEnvelope({ eventId: eid(8), type: 'bot_reply', tripId: TRIP, text: 'A herring gull.', createdAt: at(90), meta: { replyTo: eid(4) } }),
  ]
  const ids = (page: { events: { id: string }[] }) => page.events.map((event) => event.id)

  it('leaves the page with its question while the graph still has both', async () => {
    const writer = memoryWebWriter()
    const revisions = createMemoryRevisionStore()
    const stale = () => buildSnapshotFromEnvelopes(TRIP, asked())
    await publishTrip(TRIP, portsFor(writer, stale(), revisions))
    expect(pageOf(writer).events.find((event) => event.id === eid(8))?.replyTo).toBe(eid(4))

    await revisions.record(del(eid(4)))
    await publishTrip(TRIP, portsFor(writer, stale(), revisions))
    const page = pageOf(writer)
    expect(ids(page)).not.toContain(eid(4))
    expect(ids(page)).not.toContain(eid(8))
    expect(page.trip.stats.events).toBe(asked().length - 2)
  })

  it('stays when its question was only edited', async () => {
    const writer = memoryWebWriter()
    const revisions = createMemoryRevisionStore()
    await revisions.record(edit(eid(4), '@bot which gull is this?'))
    await publishTrip(TRIP, portsFor(writer, buildSnapshotFromEnvelopes(TRIP, asked()), revisions))
    expect(ids(pageOf(writer))).toEqual(expect.arrayContaining([eid(4), eid(8)]))
  })

  it('the archive alone gives the same page', async () => {
    const snapshot = await archiveOf([...asked(), del(eid(4))]).load(TRIP)
    expect(ids(snapshot)).not.toContain(eid(8))
    expect(snapshot.totalEvents).toBe(asked().length - 2)
  })
})

describe('a build starts over', () => {
  const place = { lat: 44.3, lon: -68.2 }
  const builds = async (...states: Partial<EventRevision>[]) => {
    const loads = states.map((state) => new Map([[eid(3), { deleted: false, ...state }]]))
    let count = 0
    await buildWithRevisions(
      async () => loads.shift() ?? loads.at(-1)!,
      async () => (count += 1),
    )
    return count
  }

  it.each([
    ['a new time', { createdAt: at(1) }, { createdAt: at(2) }],
    ['a new place', { place }, { place: { lat: 44.3, lon: -68.21 } }],
    ['a cleared place', { place }, { place: null }],
    ['a first place', {}, { place }],
    ['a capture time', { deleted: true }, { deleted: true, captureT: 5 }],
    ['the capture time of a fix', { deleted: true, captureT: 5 }, { deleted: true, captureT: 5, fixT: 5 }],
    ['word that an event had no place', { deleted: true }, { deleted: true, fixT: null }],
  ])('for %s', async (_, before, after) => {
    expect(await builds(before, after, after)).toBe(2)
  })

  it('for nothing else', async () => {
    expect(await builds({ place }, { place: { ...place } }, { place: { ...place } })).toBe(1)
    expect(await builds({ place: null, createdAt: at(1) }, { place: null, createdAt: at(1) })).toBe(1)
  })
})

describe('a stay behind a deleted fix', () => {
  const STAYS_TRIP = 'test-revised-stays'
  const fix = (n: number, sec: number, lat: number) =>
    makeEnvelope({ eventId: eid(n), type: 'location', tripId: STAYS_TRIP, createdAt: at(sec), meta: { lat, lon: -68.2 } })
  // Flink's stay runs from the fix at 200 s to 300 s; the fix at 330 s, far off, closed it.
  const events = (): Envelope[] => [
    makeEnvelope({ eventId: eid(31), type: 'trip_start', tripId: STAYS_TRIP, text: 'Harbor', createdAt: at(0) }),
    fix(32, 200, 44.3),
    fix(33, 240, 44.3001),
    makeEnvelope({ eventId: eid(34), type: 'note', tripId: STAYS_TRIP, text: 'coffee', createdAt: at(260) }),
    fix(35, 300, 44.3002),
    fix(36, 330, 44.31),
  ]
  const stay = makeEnvelope({
    eventId: eid(39),
    type: 'stay',
    tripId: STAYS_TRIP,
    createdAt: at(200),
    tzOffsetMin: null,
    meta: { lat: 44.3001, lon: -68.2, start: at(200), end: at(300), durationMin: 2 },
  })
  const without = (id: string) => events().filter((env) => env.eventId !== id)
  const stayPage = (writer: MemoryWebWriter) =>
    dataJsonSchema.parse(writer.files.get(`trips/${STAYS_TRIP}/data.json`))
  const publish = async (snapshot: TripSnapshot, revisions: RevisionStore, newStays: SnapshotStay[] = []) => {
    const writer = memoryWebWriter()
    await publishTrip(STAYS_TRIP, portsFor(writer, snapshot, revisions), { newStays })
    return stayPage(writer)
  }

  it('is published with its exact end', async () => {
    const page = await publish(buildSnapshotFromEnvelopes(STAYS_TRIP, [...events(), stay]), createMemoryRevisionStore())
    expect(page.stays).toEqual([{ coords: [-68.2, 44.3001], start: at(200), end: at(300), durationMin: 2 }])
    expect(page.trip.stats.events).toBe(7)
  })

  it('leaves the page while the graph still has the fix and the stay', async () => {
    const revisions = createMemoryRevisionStore()
    await revisions.record(del(eid(33), STAYS_TRIP))
    const page = await publish(buildSnapshotFromEnvelopes(STAYS_TRIP, [...events(), stay]), revisions)
    expect(page.stays).toEqual([])
    expect(page.trip.stats.events).toBe(5)
  })

  it('leaves the page by the capture time in the ledger once the graph has lost the fix', async () => {
    const revisions = createMemoryRevisionStore()
    await revisions.record(del(eid(33), STAYS_TRIP))
    await revisions.recordDeletedFix(STAYS_TRIP, eid(33), Date.parse(at(240)))
    const page = await publish(buildSnapshotFromEnvelopes(STAYS_TRIP, [...without(eid(33)), stay]), revisions)
    expect(page.stays).toEqual([])
    expect(page.trip.stats.events).toBe(5)
  })

  it('is not added back from the bus', async () => {
    // The graph-writer forwards the stays it drops, and the live-publisher passes them on.
    const recorded = createMemoryRevisionStore()
    await recorded.record(del(eid(33), STAYS_TRIP))
    await recorded.recordDeletedFix(STAYS_TRIP, eid(33), Date.parse(at(240)))
    const fromLedger = await publish(buildSnapshotFromEnvelopes(STAYS_TRIP, without(eid(33))), recorded, [stayOf(stay)!])
    expect(fromLedger.stays).toEqual([])

    // the delete is in the ledger and not yet in the graph
    const pending = createMemoryRevisionStore()
    await pending.record(del(eid(33), STAYS_TRIP))
    const fromGraph = await publish(buildSnapshotFromEnvelopes(STAYS_TRIP, events()), pending, [stayOf(stay)!])
    expect(fromGraph.stays).toEqual([])
  })

  it('is not added back from the bus when the trip is loaded from the archive', async () => {
    // The graph could not be read, and the graph-writer has not recorded the capture time yet.
    const pending = createMemoryRevisionStore()
    await pending.record(del(eid(33), STAYS_TRIP))
    const archived = buildSnapshotFromEnvelopes(STAYS_TRIP, [...events(), del(eid(33), STAYS_TRIP)])
    const page = await publish(archived, pending, [stayOf(stay)!])
    expect(page.stays).toEqual([])
  })

  it('stays when the deleted event is outside it or has no coordinates', async () => {
    const revisions = createMemoryRevisionStore()
    await revisions.record(del(eid(36), STAYS_TRIP)) // the fix that closed it
    await revisions.record(del(eid(34), STAYS_TRIP)) // a note inside it
    const page = await publish(buildSnapshotFromEnvelopes(STAYS_TRIP, [...events(), stay]), revisions, [stayOf(stay)!])
    expect(page.stays.map((s) => s.end)).toEqual([at(300)])
  })

  it('counts a fix at its exact end', async () => {
    const revisions = createMemoryRevisionStore()
    await revisions.record(del(eid(35), STAYS_TRIP))
    const page = await publish(buildSnapshotFromEnvelopes(STAYS_TRIP, [...events(), stay]), revisions)
    expect(page.stays).toEqual([])
  })

  describe('goes by the event as it was captured, whatever an edit made of it', () => {
    const place = { lat: 44.3001, lon: -68.2 }
    const photo = makeEnvelope({ eventId: eid(37), type: 'photo', tripId: STAYS_TRIP, createdAt: at(250), meta: place })
    const all = [...events(), photo, stay]

    it.each<[string, string, Parameters<typeof move>[1], boolean]>([
      ['stands around a fix moved into it', eid(36), { newCreatedAt: at(250) }, true],
      ['goes with a fix moved out of it', eid(33), { newCreatedAt: at(400) }, false],
      ['stands around a note given a place', eid(34), { place }, true],
      ['goes with a photo that lost its place', eid(37), { place: null }, false],
    ])('%s', async (_, target, change, stands) => {
      const captured = all.find((env) => env.eventId === target)!
      const t = Date.parse(captured.createdAt)
      const edited = move(target, change, STAYS_TRIP)
      const deletion = del(target, STAYS_TRIP)

      const complete = { t, located: geoOf(captured) !== null }
      const cases: [Envelope[], Capture][] = [
        [all, complete],
        [[...all, edited], complete],
        // The row of an event from before the ledger kept `located`. The
        // graph-writer completes it when it applies an edit of the place.
        [all, { t }],
        ...(change.place === undefined ? [[[...all, edited], { t }] as [Envelope[], Capture]] : []),
      ]
      for (const [graph, capture] of cases) {
        const revisions = createMemoryRevisionStore()
        await revisions.record(edited)
        await revisions.record(deletion, capture)
        const page = await publish(buildSnapshotFromEnvelopes(STAYS_TRIP, graph), revisions)
        expect(page.stays).toHaveLength(stands ? 1 : 0)
      }
      // the archive alone
      const archived = buildSnapshotFromEnvelopes(STAYS_TRIP, [...all, edited, deletion])
      expect(archived.stays).toHaveLength(stands ? 1 : 0)
    })
  })

  it('a capture time recorded during a slow build starts it over', async () => {
    // The fix reached the graph-writer after its delete, so the graph never had it.
    const revisions = createMemoryRevisionStore()
    await revisions.record(del(eid(33), STAYS_TRIP))
    const writer = memoryWebWriter()
    const ports = portsFor(writer, buildSnapshotFromEnvelopes(STAYS_TRIP, without(eid(33))), revisions)
    let loads = 0
    await publishTrip(
      STAYS_TRIP,
      {
        ...ports,
        loadRevisions: async (tripId) => {
          // the graph-writer records the time while the first build runs
          if ((loads += 1) === 2) await revisions.recordDeletedFix(STAYS_TRIP, eid(33), Date.parse(at(240)))
          return revisions.list(tripId)
        },
      },
      { newStays: [stayOf(stay)!] },
    )
    expect(loads).toBe(3)
    expect(stayPage(writer).stays).toEqual([])
  })

  it('the archive alone gives the same page', async () => {
    const snapshotOf = (all: Envelope[]) => buildSnapshotFromEnvelopes(STAYS_TRIP, all)
    expect(snapshotOf([...events(), stay, del(eid(33), STAYS_TRIP)]).stays).toEqual([])
    expect(snapshotOf([...events(), stay, del(eid(33), STAYS_TRIP)]).totalEvents).toBe(5)
    expect(snapshotOf([...events(), stay, del(eid(36), STAYS_TRIP)]).stays).toEqual([stayOf(stay)])
  })
})

describe('edits and deletes on the atlas', () => {
  const strays = [
    makeEnvelope({ eventId: eid(21), type: 'note', text: 'first', createdAt: at(0) }),
    makeEnvelope({ eventId: eid(22), type: 'photo', text: 'second', createdAt: at(5), meta: { s3Key: 'k' } }),
  ]

  it('drops deleted strays with their photos and shows edited text', async () => {
    const writer = memoryWebWriter()
    const revisions = createMemoryRevisionStore()
    const ports = {
      ...portsFor(writer, staleSnapshot(), revisions),
      strays: { loadStrays: async () => ({ strays: strayEventsFromEnvelopes(strays) }) },
    }
    await publishAtlasStrays(ports)
    expect(writer.files.has(`atlas/assets/${eid(22)}.jpg`)).toBe(true)

    await revisions.record(edit(eid(21), 'better', null))
    await revisions.record(del(eid(22), null))
    const second = await publishAtlasStrays(ports)

    expect(second).toMatchObject({ strays: 1, changed: true })
    const atlas = atlasSchema.parse(writer.files.get('atlas/data.json'))
    expect(atlas.strays.map((stray) => stray.text)).toEqual(['better'])
    expect([...writer.files.keys()].filter((key) => key.includes(eid(22)))).toEqual([])
  })

  it('puts a stray at the time and place of an edit that the graph lacks', async () => {
    const writer = memoryWebWriter()
    const revisions = createMemoryRevisionStore()
    await revisions.record(
      move(eid(21), { newCreatedAt: at(10), place: { lat: 44.4, lon: -68.4 } }, null),
    )
    await publishAtlasStrays({
      ...portsFor(writer, staleSnapshot(), revisions),
      strays: { loadStrays: async () => ({ strays: strayEventsFromEnvelopes(strays) }) },
    })
    const atlas = atlasSchema.parse(writer.files.get('atlas/data.json'))
    expect(atlas.strays.map((stray) => [stray.eventId, stray.t, stray.coords])).toEqual([
      [eid(22), at(5), null],
      [eid(21), at(10), [-68.4, 44.4]],
    ])
  })

  it('a move that lands during a slow build restarts it from fresh rows', async () => {
    const writer = memoryWebWriter()
    const revisions = createMemoryRevisionStore()
    const place = { lat: 44.4, lon: -68.4 }
    const strayMove = move(eid(21), { newCreatedAt: at(10), place }, null)
    // the graph before the graph-writer has moved the stray, then after
    let rows = strayEventsFromEnvelopes(strays)
    let loads = 0
    const base = portsFor(writer, staleSnapshot(), revisions)
    await publishAtlasStrays({
      ...base,
      strays: {
        loadStrays: async () => {
          loads += 1
          return { strays: rows }
        },
      },
      assets: {
        async publishPhoto(pageDir, id, key) {
          if (loads === 1) {
            await revisions.record(strayMove)
            rows = strayEventsFromEnvelopes([...strays, strayMove])
          }
          return base.assets.publishPhoto(pageDir, id, key)
        },
      },
    })
    expect(loads).toBe(2)
    const atlas = atlasSchema.parse(writer.files.get('atlas/data.json'))
    expect(atlas.strays.map((stray) => [stray.eventId, stray.t, stray.coords])).toEqual([
      [eid(22), at(5), null],
      [eid(21), at(10), [place.lon, place.lat]],
    ])
  })

  it('the archive alone gives the same strays', () => {
    const rows = strayEventsFromEnvelopes([
      ...strays,
      edit(eid(21), 'better', null),
      del(eid(22), null),
    ])
    expect(rows.map((row) => row.text)).toEqual(['better'])
  })

  describe('a stray reply to a deleted question', () => {
    const asking = [
      makeEnvelope({ eventId: eid(23), type: 'note', text: '@bot where am I?', createdAt: at(10) }),
      makeEnvelope({ eventId: eid(24), type: 'bot_reply', text: 'On the pier.', createdAt: at(11), meta: { replyTo: eid(23) } }),
    ]
    const atlasIds = (writer: MemoryWebWriter) =>
      atlasSchema.parse(writer.files.get('atlas/data.json')).strays.map((stray) => stray.eventId)

    it('leaves the atlas with its question while the graph still has both', async () => {
      const writer = memoryWebWriter()
      const revisions = createMemoryRevisionStore()
      const ports = {
        ...portsFor(writer, staleSnapshot(), revisions),
        strays: { loadStrays: async () => ({ strays: strayEventsFromEnvelopes([...strays, ...asking]) }) },
      }
      await publishAtlasStrays(ports)
      expect(atlasIds(writer)).toEqual([eid(21), eid(22), eid(23), eid(24)])

      await revisions.record(del(eid(23), null))
      await publishAtlasStrays(ports)
      expect(atlasIds(writer)).toEqual([eid(21), eid(22)])
    })

    it('the archive alone gives the same strays', () => {
      const rows = strayEventsFromEnvelopes([...strays, ...asking, del(eid(23), null)])
      expect(rows.map((row) => row.id)).toEqual([eid(21), eid(22)])
    })
  })
})
