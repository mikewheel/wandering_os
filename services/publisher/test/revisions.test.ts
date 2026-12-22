import { describe, expect, it } from 'vitest'
import {
  createMemoryRevisionStore,
  haversineMeters,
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
    expect(page.events.find((event) => event.id === eid(3))!.coords).toEqual([-68.25, 44.33])
    expect(page.trip.stats.km).toBe(
      Math.round(haversineMeters(44.33, -68.25, 44.34, -68.26) / 100) / 10,
    )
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
      strays: { loadStrays: async () => strayEventsFromEnvelopes(strays) },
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

  it('the archive alone gives the same strays', () => {
    const rows = strayEventsFromEnvelopes([
      ...strays,
      edit(eid(21), 'better', null),
      del(eid(22), null),
    ])
    expect(rows.map((row) => row.text)).toEqual(['better'])
  })
})
