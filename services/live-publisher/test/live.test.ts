import { describe, expect, it } from 'vitest'
import type { PrivacyZone } from '@wos/shared'
import { dataJsonSchema, liveJsonSchema, tripsIndexSchema } from '@wos/publisher'
import { createLivePublisherHandler } from '../src/live.js'
import { at, eid, esmEvent, fakeWorld, makeEnvelope } from './helpers.js'

const TRIP = 'test-live-page-1'

const seed = () => [
  makeEnvelope({ eventId: eid(1), type: 'trip_start', tripId: TRIP, text: 'Page · Jul 2026', createdAt: at(0) }),
  makeEnvelope({ eventId: eid(2), type: 'location_stream', tripId: TRIP, createdAt: at(60), meta: { lat: 37.7833, lon: -122.4021 } }),
  makeEnvelope({ eventId: eid(3), type: 'location_stream', tripId: TRIP, createdAt: at(120), meta: { lat: 37.785, lon: -122.4 } }),
  makeEnvelope({ eventId: eid(4), type: 'note', tripId: TRIP, text: 'hello', createdAt: at(130) }),
]

const statsRecord = (over: Record<string, unknown> = {}) => ({
  schema: 'live_stats.v1',
  tripId: TRIP,
  windowEnd: at(180),
  km: 3.2,
  paceMinPerKm: 12.5,
  events: 42,
  ...over,
})

describe('live-publisher page regeneration (PRD §9.3)', () => {
  it('merges the latest live_stats.v1 into live.json; data.json stats stay canonical', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)

    await handler(
      esmEvent([
        { value: seed()[3]! },
        { value: statsRecord({ windowEnd: at(120), km: 2.9 }) },
        { value: statsRecord() }, // newer window wins
      ]),
    )

    const live = liveJsonSchema.parse(world.writer.files.get(`trips/${TRIP}/live.json`))
    expect(live.status).toBe('live')
    expect(live.stats.km).toBe(3.2)
    expect(live.stats.paceMinPerKm).toBe(12.5)
    expect(live.stats.events).toBe(42)

    const data = dataJsonSchema.parse(world.writer.files.get(`trips/${TRIP}/data.json`))
    expect(data.trip.endedAt).toBeNull()
    expect(data.trip.status).toBe('live')
    // canonical stats from the snapshot, not the Flink merge
    expect(data.trip.stats.events).toBe(4)
    expect(data.trip.stats.km).not.toBe(3.2)
  })

  it('keeps last-known stats through a debounced batch and applies them later', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)

    await handler(esmEvent([{ value: seed()[3]! }])) // publish #1, no stats yet
    world.clock.advanceSec(10)
    // stats-only batch inside the window: debounced, but the marker keeps them
    await handler(esmEvent([{ value: statsRecord() }].map((m) => ({ ...m }))))
    expect(world.dataWrites(TRIP)).toHaveLength(1)

    world.clock.advanceSec(60)
    await handler(esmEvent([{ value: seed()[3]! }]))
    const live = liveJsonSchema.parse(world.writer.files.get(`trips/${TRIP}/live.json`))
    expect(live.stats.km).toBe(3.2) // survived the debounce in the marker store
  })

  it('scrubs privacy zones on the live path too (PRD §4.6 layer d)', async () => {
    const zone: PrivacyZone = {
      id: 'z1',
      name: 'hotel',
      // the two seed fixes are ~264 m apart: 150 m swallows only the second
      center: { lat: 37.785, lon: -122.4 },
      radiusM: 150,
      kind: 'lodging',
    }
    const world = fakeWorld({ store: seed(), zones: [zone] })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: seed()[3]! }]))

    const data = dataJsonSchema.parse(world.writer.files.get(`trips/${TRIP}/data.json`))
    // the 37.785 fix is inside the zone → dropped; the note anchored to it → null coords, and no
    // mark that its place came from the route
    expect(data.route.coordinates).toEqual([[-122.4021, 37.7833]])
    const note = data.events.find((e) => e.id === eid(4))
    expect(note?.coords).toBeNull()
    expect(note).not.toHaveProperty('coordsFrom')
    expect(JSON.stringify(data)).not.toContain('37.785,')
    liveJsonSchema.parse(world.writer.files.get(`trips/${TRIP}/live.json`))
  })

  it('trip_end in the batch forces archived even while the graph still says live', async () => {
    // the graph (fake store) has NOT seen trip_end yet — consumer groups race
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    const end = makeEnvelope({ eventId: eid(9), type: 'trip_end', tripId: TRIP, createdAt: at(200) })
    await handler(esmEvent([{ value: end }]))

    const live = liveJsonSchema.parse(world.writer.files.get(`trips/${TRIP}/live.json`))
    expect(live.status).toBe('archived')
    const data = dataJsonSchema.parse(world.writer.files.get(`trips/${TRIP}/data.json`))
    expect(data.trip.endedAt).toBe(at(200))
  })

  it('malformed live_stats records are ignored; untripped envelopes go to the atlas, never a trip page', async () => {
    const stray = makeEnvelope({ eventId: eid(20), type: 'note', text: 'untripped', createdAt: at(10) })
    const world = fakeWorld({ store: [...seed(), stray] })
    const handler = createLivePublisherHandler(world.deps)
    await handler(
      esmEvent([
        { value: { schema: 'live_stats.v1', bogus: true } },
        { value: stray },
        { value: seed()[3]! },
      ]),
    )
    expect(world.dataWrites(TRIP)).toHaveLength(1)
    // the untripped note has no trip page — it lands in atlas/data.json (§9.7)
    expect(world.writer.puts.filter((p) => p.key.includes('null'))).toHaveLength(0)
    const atlas = world.writer.files.get('atlas/data.json') as {
      trips: { id: string }[]
      strays: { eventId: string }[]
    }
    expect(atlas.strays.map((s) => s.eventId)).toEqual([eid(20)])
    expect(atlas.trips.map((t) => t.id)).toEqual([TRIP])
  })

  it('maintains trips/index.json through the live path (shared publisher core)', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: seed()[3]! }]))

    const index = tripsIndexSchema.parse(world.writer.files.get('trips/index.json'))
    expect(index.trips.map((t) => t.id)).toEqual([TRIP])
    expect(index.trips[0]!.status).toBe('live')
    // friend-facing surface: names and dates only, never coordinates
    expect(JSON.stringify(index)).not.toContain('37.78')
  })

  it('a voice note on a live trip publishes its file and transcript (PRD §9.2)', async () => {
    const voiceNote = makeEnvelope({
      eventId: eid(5), type: 'audio', tripId: TRIP, text: 'Sound of rain', createdAt: at(140),
      meta: { s3Key: 'assets/rain.m4a', transcript: 'rain on the tent' },
    })
    const world = fakeWorld({ store: [...seed(), voiceNote] })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: voiceNote }]))

    const data = dataJsonSchema.parse(world.writer.files.get(`trips/${TRIP}/data.json`))
    expect(data.events.find((event) => event.id === eid(5))).toMatchObject({
      text: 'Sound of rain',
      media: { kind: 'audio', src: `assets/${eid(5)}.m4a` },
      transcript: 'rain on the tent',
    })
    expect(world.writer.files.has(`trips/${TRIP}/assets/${eid(5)}.m4a`)).toBe(true)
  })

  it('a video on a live trip publishes its file and its poster (PRD §9.2)', async () => {
    const video = makeEnvelope({
      eventId: eid(6), type: 'video', tripId: TRIP, text: 'Ferry leaving', createdAt: at(150),
      meta: { s3Key: 'assets/ferry.mp4', mime: 'video/mp4' },
    })
    const world = fakeWorld({ store: [...seed(), video] })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: video }]))

    const data = dataJsonSchema.parse(world.writer.files.get(`trips/${TRIP}/data.json`))
    expect(data.events.find((event) => event.id === eid(6))).toMatchObject({
      type: 'video',
      text: 'Ferry leaving',
      asset: { src: `assets/${eid(6)}.jpg`, thumb: `assets/${eid(6)}.thumb.jpg` },
      media: { kind: 'video', src: `assets/${eid(6)}.mp4`, w: 1280, h: 720 },
    })
    expect(world.writer.files.has(`trips/${TRIP}/assets/${eid(6)}.mp4`)).toBe(true)
  })

  it('a poison record throws so the ESM retries → DLT (PRD §5.5)', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    await expect(
      handler(esmEvent([{ value: { schema: 1, type: 'nope' } }])),
    ).rejects.toThrow()
    expect(world.writer.puts).toHaveLength(0)
  })
})
