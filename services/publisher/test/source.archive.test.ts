import { describe, expect, it } from 'vitest'
import { haversineMeters, type Envelope } from '@wos/shared'
import {
  TripNotFoundError,
  buildSnapshotFromEnvelopes,
  createArchiveStraySource,
  createArchiveTripLister,
  createArchiveTripSource,
  createFallbackTripSource,
  type ArchiveReader,
  type TripSource,
} from '../src/source.js'
import { dataJsonSchema, liveJsonSchema } from '../src/schema.js'
import { publishTrip, dataKeyFor, liveKeyFor } from '../src/core.js'
import { at, eid, makeEnvelope, memoryWebWriter } from './helpers.js'

const TRIP = 'test-archive-1'

const fixes = [
  { lat: 37.7833, lon: -122.4021 },
  { lat: 37.785, lon: -122.4 },
  { lat: 37.7887, lon: -122.3947 },
]

const envelopes: Envelope[] = [
  makeEnvelope({ eventId: eid(1), type: 'trip_start', tripId: TRIP, text: 'Archive · Jun 2026', createdAt: at(0) }),
  makeEnvelope({ eventId: eid(2), type: 'location_stream', tripId: TRIP, createdAt: at(60), meta: fixes[0]! }),
  makeEnvelope({ eventId: eid(3), type: 'location_stream', tripId: TRIP, createdAt: at(120), meta: fixes[1]! }),
  makeEnvelope({ eventId: eid(4), type: 'location_stream', tripId: TRIP, createdAt: at(180), meta: fixes[2]! }),
  // photo without coords → anchors to the nearest fix in time (AT approximation)
  makeEnvelope({
    eventId: eid(5), type: 'photo', tripId: TRIP, createdAt: at(130),
    text: 'coffee', meta: { s3Key: `assets/${eid(5)}/attachment.jpg`, mime: 'image/jpeg' },
  }),
  // @bot ask + reply
  makeEnvelope({ eventId: eid(6), type: 'note', tripId: TRIP, text: '@bot where am I?', createdAt: at(200) }),
  makeEnvelope({ eventId: eid(7), type: 'bot_reply', tripId: TRIP, text: 'On Howard.', createdAt: at(260), meta: { replyTo: eid(6) } }),
  // a Flink-derived stay
  makeEnvelope({ eventId: eid(8), type: 'stay', tripId: TRIP, createdAt: at(300), meta: { ...fixes[1]!, durationMin: 20 } }),
  makeEnvelope({ eventId: eid(9), type: 'trip_summary', tripId: TRIP, text: 'A fine loop.', createdAt: at(500) }),
  makeEnvelope({ eventId: eid(10), type: 'trip_end', tripId: TRIP, createdAt: at(600) }),
  // a sensor event counts toward stats.events but is never published as content
  makeEnvelope({ eventId: eid(11), type: 'sensor_snapshot', tripId: TRIP, createdAt: at(90), meta: { steps: 12 } }),
  // another trip entirely — must be filtered out
  makeEnvelope({ eventId: eid(12), type: 'note', tripId: 'test-other', text: 'elsewhere', createdAt: at(60) }),
  // untripped
  makeEnvelope({ eventId: eid(13), type: 'note', text: 'untripped', createdAt: at(60) }),
]

/** A graph that does not answer. */
const downGraph: TripSource = {
  async load() {
    throw new Error('Neo.ClientError: connection refused')
  },
}

/** In-memory stand-in for the S3 archive: events/…/event.json objects. */
function memoryArchive(all: Envelope[]): ArchiveReader {
  const objects = new Map(
    all.map((env) => {
      const [yyyy, mm, dd] = env.createdAt.slice(0, 10).split('-')
      return [`events/${yyyy}/${mm}/${dd}/${env.eventId}/event.json`, JSON.stringify(env)]
    }),
  )
  return {
    async *listEventKeys() {
      for (const key of objects.keys()) yield key
    },
    async get(key) {
      const body = objects.get(key)
      if (body === undefined) throw new Error(`no such key: ${key}`)
      return body
    },
  }
}

describe('S3-archive TripSource (PRD §9.2: publishing never requires the graph)', () => {
  it('builds the same snapshot shape the graph source builds', async () => {
    const source = createArchiveTripSource(memoryArchive(envelopes))
    const snapshot = await source.load(TRIP)

    expect(snapshot.tripId).toBe(TRIP)
    expect(snapshot.name).toBe('Archive · Jun 2026')
    expect(snapshot.summary).toBe('A fine loop.')
    expect(snapshot.status).toBe('archived')
    expect(snapshot.startedAt).toBe(at(0))
    expect(snapshot.endedAt).toBe(at(600))
    expect(snapshot.tzOffsetMin).toBe(-420)

    // track: the three fixes in t order; the stay stays off the track
    expect(snapshot.track.map((f) => f.lat)).toEqual(fixes.map((f) => f.lat))
    const expectedMeters =
      haversineMeters(fixes[0]!.lat, fixes[0]!.lon, fixes[1]!.lat, fixes[1]!.lon) +
      haversineMeters(fixes[1]!.lat, fixes[1]!.lon, fixes[2]!.lat, fixes[2]!.lon)
    expect(snapshot.trackMeters).toBeCloseTo(expectedMeters, 6)

    expect(snapshot.stays).toHaveLength(1)
    expect(snapshot.stays[0]).toMatchObject({ lat: fixes[1]!.lat, durationMin: 20 })

    // content events only, ordered; sensor/raw ticks excluded
    expect(snapshot.events.map((e) => e.id)).toEqual(
      [eid(1), eid(5), eid(6), eid(7), eid(9), eid(10)],
    )
    const photo = snapshot.events.find((e) => e.id === eid(5))!
    expect(photo.lat).toBe(fixes[1]!.lat) // anchored to the 120 s fix (10 s away)
    expect(photo.s3Key).toBe(`assets/${eid(5)}/attachment.jpg`)
    const reply = snapshot.events.find((e) => e.id === eid(7))!
    expect(reply.replyTo).toBe(eid(6))

    // stats.events counts every event of the trip, sensor included
    expect(snapshot.totalEvents).toBe(11)
  })

  it('throws TripNotFoundError for an unknown trip', async () => {
    const source = createArchiveTripSource(memoryArchive(envelopes))
    await expect(source.load('test-nope')).rejects.toBeInstanceOf(TripNotFoundError)
  })

  it('has no name and no start for a trip whose trip_start is not archived, as the graph has none', async () => {
    const trip = 'test-startless-1'
    const snapshot = await createArchiveTripSource(
      memoryArchive([
        makeEnvelope({ eventId: eid(60), type: 'location_stream', tripId: trip, createdAt: at(0), meta: fixes[0]! }),
        makeEnvelope({ eventId: eid(61), type: 'note', tripId: trip, text: 'coffee', createdAt: at(60) }),
      ]),
    ).load(trip)
    expect(snapshot).toMatchObject({ name: null, startedAt: null })
  })

  it('publishes end-to-end from the archive alone (graph down)', async () => {
    const source = createFallbackTripSource(
      downGraph,
      createArchiveTripSource(memoryArchive(envelopes)),
    )
    const writer = memoryWebWriter()
    const result = await publishTrip(TRIP, {
      source,
      loadZones: async () => [],
      assets: {
        async publishPhoto(tripId, eventId) {
          return { src: `assets/${eventId}.jpg`, thumb: `assets/${eventId}.thumb.jpg`, w: 1600, h: 1067 }
        },
      },
      writer,
    })

    const data = dataJsonSchema.parse(writer.files.get(dataKeyFor(TRIP)))
    const live = liveJsonSchema.parse(writer.files.get(liveKeyFor(TRIP)))
    expect(data.trip.status).toBe('archived')
    expect(live.status).toBe('archived')
    expect(live.headEventId).toBe(eid(10))
    expect(data.events.find((e) => e.id === eid(5))?.asset).toMatchObject({
      src: `assets/${eid(5)}.jpg`,
      w: 1600,
    })
    if (result.status === 'hidden') throw new Error('trip unexpectedly hidden')
    expect(result.assetsPublished).toBe(1)
    // cache semantics ride the objects too, not just CloudFront behaviors
    expect(writer.puts.find((p) => p.key.endsWith('live.json'))?.cacheControl).toContain('no-cache')
  })

  it('the archive alone cannot publish a deleted trip', async () => {
    const tripDelete = makeEnvelope({ eventId: eid(14), type: 'trip_delete', tripId: TRIP, createdAt: at(700) })
    const archive = memoryArchive([...envelopes, tripDelete])
    const source = createArchiveTripSource(archive)
    await expect(source.load(TRIP)).rejects.toBeInstanceOf(TripNotFoundError)
    // the other trip in the same archive is untouched
    await expect(source.load('test-other')).resolves.toMatchObject({ tripId: 'test-other' })

    // graph down and no tombstone to read, as after a lost ledger
    const writer = memoryWebWriter()
    await expect(
      publishTrip(TRIP, {
        source: createFallbackTripSource(downGraph, source),
        loadZones: async () => [],
        assets: { publishPhoto: async () => null },
        writer,
      }),
    ).rejects.toBeInstanceOf(TripNotFoundError)
    expect(writer.puts).toEqual([])
  })

  it('marks the places it takes from the route, and no other', async () => {
    const trip = 'test-lent-places-1'
    const own = { lat: 37.7925, lon: -122.3905 }
    const source = createArchiveTripSource(
      memoryArchive([
        makeEnvelope({ eventId: eid(50), type: 'trip_start', tripId: trip, text: 'Pier', createdAt: at(0) }),
        makeEnvelope({ eventId: eid(51), type: 'location_stream', tripId: trip, createdAt: at(60), meta: fixes[0]! }),
        makeEnvelope({ eventId: eid(52), type: 'note', tripId: trip, text: 'no place of its own', createdAt: at(70) }),
        makeEnvelope({ eventId: eid(53), type: 'photo', tripId: trip, text: 'geotagged', createdAt: at(80), meta: own }),
        // more than 15 minutes after the last fix
        makeEnvelope({ eventId: eid(54), type: 'note', tripId: trip, text: 'no fix near', createdAt: at(2000) }),
      ]),
    )
    const writer = memoryWebWriter()
    await publishTrip(trip, {
      source,
      loadZones: async () => [],
      assets: { publishPhoto: async () => null },
      writer,
    })
    const lonLat = (p: { lat: number; lon: number }) => [p.lon, p.lat]
    const { events } = dataJsonSchema.parse(writer.files.get(dataKeyFor(trip)))
    expect(events.map(({ id, coords, coordsFrom }) => [id, coords, coordsFrom])).toEqual([
      [eid(50), lonLat(fixes[0]!), 'route'],
      [eid(52), lonLat(fixes[0]!), 'route'],
      [eid(53), lonLat(own), undefined],
      [eid(54), null, undefined],
    ])
    // the key is left out, not written empty
    expect(events.filter((event) => 'coordsFrom' in event).map((event) => event.id)).toEqual([eid(50), eid(52)])
  })

  it('carries the transcript of a voice note, as the graph-writer stores it', () => {
    const trip = 'test-transcripts-1'
    const voice = (n: number, meta: Envelope['meta'], type: Envelope['type'] = 'audio') =>
      makeEnvelope({ eventId: eid(n), type, tripId: trip, text: 'Sound of rain', createdAt: at(n), meta })
    const snapshot = buildSnapshotFromEnvelopes(trip, [
      makeEnvelope({ eventId: eid(30), type: 'trip_start', tripId: trip, text: 'Rain', createdAt: at(0) }),
      voice(31, { s3Key: 'assets/a.m4a', transcript: 'rain on the tent' }),
      voice(32, { transcript: '' }),
      voice(33, { transcript: 42 }),
      voice(34, {}),
      voice(35, { transcript: 'a note is not a voice note' }, 'note'),
    ])
    expect(snapshot.events.map((event) => [event.id, event.transcript])).toEqual([
      [eid(30), null],
      [eid(31), 'rain on the tent'],
      [eid(32), null],
      [eid(33), null],
      [eid(34), null],
      [eid(35), null],
    ])
  })

  it('keeps video events, with the key of their file, now that video is a published type', () => {
    const trip = 'test-videos-1'
    const snapshot = buildSnapshotFromEnvelopes(trip, [
      makeEnvelope({ eventId: eid(40), type: 'trip_start', tripId: trip, text: 'Ferry', createdAt: at(0) }),
      makeEnvelope({
        eventId: eid(41), type: 'video', tripId: trip, text: 'Ferry leaving', createdAt: at(10),
        meta: { s3Key: `assets/${eid(41)}/attachment.mp4`, mime: 'video/mp4' },
      }),
      makeEnvelope({ eventId: eid(42), type: 'video', tripId: trip, text: 'no file', createdAt: at(20) }),
    ])
    expect(snapshot.events.map((event) => [event.id, event.type, event.s3Key])).toEqual([
      [eid(40), 'trip_start', null],
      [eid(41), 'video', `assets/${eid(41)}/attachment.mp4`],
      [eid(42), 'video', null],
    ])
  })

  it('buildSnapshotFromEnvelopes derives days across the trip-local calendar', () => {
    const trip = 'test-days-1'
    const overnight = [
      makeEnvelope({ eventId: eid(20), type: 'trip_start', tripId: trip, text: 'Overnight', createdAt: '2026-06-26T16:30:00.000Z' }),
      // 2026-06-27T05:00Z = 22:00 PDT on the 26th — same local day
      makeEnvelope({ eventId: eid(21), type: 'note', tripId: trip, text: 'late', createdAt: '2026-06-27T05:00:00.000Z' }),
      // 2026-06-27T18:00Z = 11:00 PDT on the 27th — second local day
      makeEnvelope({ eventId: eid(22), type: 'trip_end', tripId: trip, createdAt: '2026-06-27T18:00:00.000Z' }),
    ]
    const snapshot = buildSnapshotFromEnvelopes(trip, overnight)
    expect(snapshot.tzOffsetMin).toBe(-420)
    expect(snapshot.events).toHaveLength(3)
  })
})

describe('what a snapshot says about the fallback', () => {
  const archive = createArchiveTripSource(memoryArchive(envelopes))
  const answeringGraph = (held: Envelope[]): TripSource => ({
    load: async (tripId) => buildSnapshotFromEnvelopes(tripId, held),
  })

  it('is that it was used, when the graph did not answer', async () => {
    expect(await createFallbackTripSource(downGraph, archive).load(TRIP)).toEqual({
      ...(await archive.load(TRIP)),
      fromFallback: true,
    })
  })

  it('is nothing, when the graph answered', async () => {
    const graph = answeringGraph(envelopes)
    expect(await createFallbackTripSource(graph, archive).load(TRIP)).toEqual(await graph.load(TRIP))
  })

  it('is nothing, when the graph answered that it has no such trip', async () => {
    const empty = answeringGraph([])
    await expect(empty.load(TRIP)).rejects.toBeInstanceOf(TripNotFoundError)
    expect(await createFallbackTripSource(empty, archive).load(TRIP)).toEqual(await archive.load(TRIP))
  })

  it('is nothing, when the archive is the only source', async () => {
    expect(await archive.load(TRIP)).not.toHaveProperty('fromFallback')
  })

  it.each<[string, TripSource, boolean]>([
    ['a graph that did not answer', downGraph, true],
    ['a graph that answered', answeringGraph(envelopes), false],
    ['a graph without the trip', answeringGraph([]), false],
  ])('reaches the result of a publish over %s', async (_, graph, fromFallback) => {
    const result = await publishTrip(TRIP, {
      source: createFallbackTripSource(graph, archive),
      loadZones: async () => [],
      assets: { publishPhoto: async () => null },
      writer: memoryWebWriter(),
    })
    expect(result).toMatchObject({ status: 'archived', fromFallback })
  })
})

describe('reading the archive', () => {
  /** 100 notes of the trip and 100 outside every trip. */
  const many = Array.from({ length: 200 }, (_, i) =>
    makeEnvelope({ eventId: eid(1000 + i), tripId: i % 2 ? null : TRIP, text: `note ${i}`, createdAt: at(i) }),
  )

  /** Answers each request after `delayMs`, and counts the requests. */
  const slowArchive = (all: Envelope[], delayMs: (key: string) => number = () => 1) => {
    const archive = memoryArchive(all)
    const requests = { sent: 0, open: 0, mostOpen: 0 }
    const reader: ArchiveReader = {
      listEventKeys: () => archive.listEventKeys(),
      async get(key) {
        requests.sent += 1
        requests.open += 1
        requests.mostOpen = Math.max(requests.mostOpen, requests.open)
        await new Promise((resolve) => setTimeout(resolve, delayMs(key)))
        requests.open -= 1
        return archive.get(key)
      },
    }
    return { reader, requests }
  }

  it.each<[string, (reader: ArchiveReader) => Promise<unknown[]>, number]>([
    ['a trip', async (reader) => (await createArchiveTripSource(reader).load(TRIP)).events, 100],
    ['the strays', async (reader) => (await createArchiveStraySource(reader).loadStrays()).strays, 100],
    ['the list of trips', (reader) => createArchiveTripLister(reader).listTripIds(), 1],
  ])('asks for twenty-five events at a time to load %s', async (_, load, found) => {
    const { reader, requests } = slowArchive(many)
    expect(await load(reader)).toHaveLength(found)
    expect(requests).toEqual({ sent: 200, open: 0, mostOpen: 25 })
  })

  it('gives the same trip whatever order the answers come in', async () => {
    // Nothing but the order of the keys tells the last two apart.
    const twins = [14, 15].map((n) =>
      makeEnvelope({ eventId: eid(n), tripId: TRIP, text: `twin ${n}`, createdAt: at(550), seq: undefined }),
    )
    const all = [...envelopes, ...twins]
    // the later the event, the sooner its answer
    const { reader } = slowArchive(all, (key) => 50 - 3 * Number(key.split('/')[4]!.slice(-2)))
    const trip = await createArchiveTripSource(reader).load(TRIP)
    expect(trip).toEqual(await createArchiveTripSource(memoryArchive(all)).load(TRIP))
    expect(trip.events.map((event) => event.id).slice(-3)).toEqual([eid(14), eid(15), eid(10)])
  })

  it('fails with the first event it cannot read, and asks for no more', async () => {
    const { reader, requests } = slowArchive(many)
    const load = createArchiveTripSource({
      ...reader,
      get: async (key) => {
        if (key.includes(eid(1010))) throw new Error('access denied')
        return reader.get(key)
      },
    }).load(TRIP)
    await expect(load).rejects.toThrow('access denied')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(requests).toMatchObject({ sent: 24, open: 0 })
  })
})
