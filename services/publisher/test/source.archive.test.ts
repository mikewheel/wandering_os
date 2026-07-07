import { describe, expect, it } from 'vitest'
import { haversineMeters, type Envelope, type GraphClient } from '@wos/shared'
import {
  TripNotFoundError,
  buildSnapshotFromEnvelopes,
  createArchiveTripSource,
  createFallbackTripSource,
  createGraphTripSource,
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

  it('publishes end-to-end from the archive alone (graph down)', async () => {
    const downGraph: TripSource = {
      async load() {
        throw new Error('Neo.ClientError: connection refused')
      },
    }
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

  it('excludes meta.smoke/meta.test events from the published snapshot (archive path)', () => {
    // A smoke note that landed inside a trip (or an integration-test event)
    // must never reach data.json — the archive keeps it, the publish drops it.
    const trip = 'test-smoke-1'
    const withSmoke = [
      makeEnvelope({ eventId: eid(30), type: 'trip_start', tripId: trip, text: 'Smoke · Jul 2026', createdAt: at(0) }),
      makeEnvelope({ eventId: eid(31), type: 'note', tripId: trip, text: 'real note', createdAt: at(60) }),
      makeEnvelope({ eventId: eid(32), type: 'note', tripId: trip, text: 'wos smoke test — safe to delete', createdAt: at(90), meta: { smoke: true } }),
      makeEnvelope({ eventId: eid(33), type: 'bot_reply', tripId: trip, text: '@bot reply to smoke', createdAt: at(120), meta: { test: true, replyTo: eid(32) } }),
      makeEnvelope({ eventId: eid(34), type: 'trip_end', tripId: trip, createdAt: at(600) }),
    ]
    const snapshot = buildSnapshotFromEnvelopes(trip, withSmoke)
    const ids = snapshot.events.map((e) => e.id)
    expect(ids).toContain(eid(31))
    expect(ids).not.toContain(eid(32)) // meta.smoke withheld
    expect(ids).not.toContain(eid(33)) // meta.test withheld
    // totalEvents (stats.events) counts only the published events, not the test ones
    expect(snapshot.totalEvents).toBe(3)
  })

  it('the graph trip source withholds test-flagged nodes on every subquery', async () => {
    // The graph-path twin of the archive filter: graph-writer stamps e.test on
    // smoke/test events, and every trip subquery (events, track, meters, stays,
    // count) excludes them with `NOT coalesce(<node>.test, false)`.
    const queries: string[] = []
    const graph: GraphClient = {
      read: async (cypher: string) => {
        queries.push(cypher)
        // first read is the trip header — return a row so load() proceeds
        return queries.length === 1 ? [{ name: 'T', status: 'archived', endedAt: at(600) }] : []
      },
      transaction: async () => {
        throw new Error('read-only')
      },
      close: async () => {},
    }
    await createGraphTripSource(graph).load('test-graph-1')
    const filtered = queries.filter((q) => /coalesce\((\w+)\.test, false\)/.test(q))
    // track, meters, stays, events, count — all five node-scanning subqueries
    expect(filtered).toHaveLength(5)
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
