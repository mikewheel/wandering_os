import { describe, expect, it } from 'vitest'
import { atlasSchema, ATLAS_KEY } from '@wos/publisher'
import { createLivePublisherHandler } from '../src/live.js'
import { ATLAS_MARKER } from '../src/markers.js'
import { at, eid, esmEvent, fakeWorld, makeEnvelope } from './helpers.js'

const TRIP = 'test-atlas-live-1'

const strayNote = (n: number, over: Record<string, unknown> = {}) =>
  makeEnvelope({
    eventId: eid(100 + n),
    type: 'note',
    tripId: null,
    text: `stray ${n}`,
    createdAt: at(n * 30),
    meta: { lat: 37.7833, lon: -122.4021 },
    ...over,
  })

/** An envelope that touches nothing: untripped AND not a publishable type. */
const unrelated = (n: number) =>
  makeEnvelope({
    eventId: eid(180 + n),
    type: 'location_stream',
    tripId: null,
    createdAt: at(600 + n),
    meta: { lat: 37.7, lon: -122.4 },
  })

/**
 * Every consumer ships a duplicate-delivery test BEFORE its handler logic
 * (CLAUDE.md / PRD §5.5). The stray path inherits the trip path's two-layer
 * idempotency: debounce marker (its own ATLAS/PUBLISH row) + atlas changed gate.
 */
describe('atlas stray duplicate delivery is a no-op', () => {
  it('the same untripped batch delivered twice regenerates once', async () => {
    const world = fakeWorld({ store: [strayNote(1)] })
    const handler = createLivePublisherHandler(world.deps)
    const batch = esmEvent([{ value: strayNote(1) }])

    await handler(batch)
    await handler(batch) // redelivery lands inside the debounce window
    expect(world.writer.puts.filter((p) => p.key === ATLAS_KEY)).toHaveLength(1)
  })

  it('a redelivery outside the debounce window hits the changed gate instead', async () => {
    const world = fakeWorld({ store: [strayNote(1)] })
    const handler = createLivePublisherHandler(world.deps)
    const batch = esmEvent([{ value: strayNote(1) }])

    await handler(batch)
    world.clock.advanceSec(60) // debounce (45 s) has passed
    await handler(batch) // regenerates — but the content is identical
    expect(world.writer.puts.filter((p) => p.key === ATLAS_KEY)).toHaveLength(1)
  })
})

describe('live-publisher atlas stray regeneration (PRD §9.7)', () => {
  it('an untripped published-type event publishes the strays half of the atlas', async () => {
    const world = fakeWorld({ store: [strayNote(1), strayNote(2, { meta: {} })] })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: strayNote(1) }]))

    const atlas = atlasSchema.parse(world.writer.files.get(ATLAS_KEY))
    expect(atlas.strays.map((s) => s.eventId)).toEqual([eid(101), eid(102)])
    expect(atlas.strays[0]!.coords).toEqual([-122.4021, 37.7833])
    expect(atlas.strays[1]!.coords).toBeNull() // location-less strays surface too
    expect(atlas.trips).toEqual([])
  })

  it('an untripped video rebuilds the strays and carries its file and poster', async () => {
    const video = makeEnvelope({
      eventId: eid(130), type: 'video', tripId: null, text: 'Ferry leaving', createdAt: at(0),
      meta: { s3Key: 'assets/ferry.mp4', lat: 37.7955, lon: -122.3937 },
    })
    const world = fakeWorld({ store: [video] })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: video }]))

    const atlas = atlasSchema.parse(world.writer.files.get(ATLAS_KEY))
    expect(atlas.strays).toEqual([
      {
        eventId: eid(130),
        type: 'video',
        t: at(0),
        coords: [-122.3937, 37.7955],
        text: 'Ferry leaving',
        asset: `assets/${eid(130)}.jpg`,
        thumb: `assets/${eid(130)}.thumb.jpg`,
        media: { kind: 'video', src: `assets/${eid(130)}.mp4`, durationSec: 42.5, w: 1280, h: 720 },
      },
    ])
    expect(world.writer.files.has(`atlas/assets/${eid(130)}.mp4`)).toBe(true)
  })

  it('unpublishable untripped types never schedule a regeneration', async () => {
    const world = fakeWorld({
      store: [
        makeEnvelope({ eventId: eid(120), type: 'llm_exchange', tripId: null, text: 'private', createdAt: at(0) }),
      ],
    })
    const handler = createLivePublisherHandler(world.deps)
    await handler(
      esmEvent([
        { value: makeEnvelope({ eventId: eid(120), type: 'llm_exchange', tripId: null, text: 'private', createdAt: at(0) }) },
        { value: makeEnvelope({ eventId: eid(121), type: 'location_stream', tripId: null, createdAt: at(5), meta: { lat: 1, lon: 2 } }) },
      ]),
    )
    expect(world.writer.puts).toHaveLength(0)
    expect(await world.markers.get(ATLAS_MARKER)).toBeUndefined()
  })

  it('debounces stray regeneration under the same lever as trips (WOS_DEBOUNCE_SEC)', async () => {
    const world = fakeWorld({ store: [strayNote(1)], debounceSec: 300 })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: strayNote(1) }]))
    world.clock.advanceSec(200)
    world.store.push(strayNote(2)) // new stray arrives inside the raised window
    await handler(esmEvent([{ value: strayNote(2) }]))
    expect(world.writer.puts.filter((p) => p.key === ATLAS_KEY)).toHaveLength(1)

    // Kafka committed those offsets — stray 2 is never redelivered. The flush
    // must ride the next invocation of ANY kind once the window has elapsed.
    world.clock.advanceSec(301)
    await handler(esmEvent([{ value: unrelated(1) }]))
    const atlas = atlasSchema.parse(world.writer.files.get(ATLAS_KEY))
    expect(atlas.strays).toHaveLength(2)
  })

  it('a stray inside the debounce window is deferred, not dropped (trailing edge)', async () => {
    const world = fakeWorld({ store: [strayNote(1)] })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: strayNote(1) }])) // leading edge publishes

    world.clock.advanceSec(30)
    world.store.push(strayNote(2))
    await handler(esmEvent([{ value: strayNote(2) }])) // inside the 45 s window
    expect(world.writer.puts.filter((p) => p.key === ATLAS_KEY)).toHaveLength(1)
    expect((await world.markers.get(ATLAS_MARKER))?.pendingSince).toBeDefined()

    // Offsets are committed — stray 2 will never be redelivered. The deferred
    // touch must flush on the next invocation past the window, even one that
    // carries no publishable stray at all.
    world.clock.advanceSec(20) // 50 s since the publish — window elapsed
    await handler(esmEvent([{ value: unrelated(1) }]))
    const atlas = atlasSchema.parse(world.writer.files.get(ATLAS_KEY))
    expect(atlas.strays.map((s) => s.eventId)).toEqual([eid(101), eid(102)])
    expect((await world.markers.get(ATLAS_MARKER))?.pendingSince).toBeUndefined()
  })

  it('a pending flush stays deferred while the window is still open', async () => {
    const world = fakeWorld({ store: [strayNote(1)] })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: strayNote(1) }]))

    world.clock.advanceSec(10)
    world.store.push(strayNote(2))
    await handler(esmEvent([{ value: strayNote(2) }])) // deferred at 10 s
    world.clock.advanceSec(10) // 20 s — still inside the window
    await handler(esmEvent([{ value: unrelated(1) }]))
    expect(world.writer.puts.filter((p) => p.key === ATLAS_KEY)).toHaveLength(1)
    expect((await world.markers.get(ATLAS_MARKER))?.pendingSince).toBeDefined()

    world.clock.advanceSec(30) // 50 s — window elapsed → flush
    await handler(esmEvent([{ value: unrelated(2) }]))
    const atlas = atlasSchema.parse(world.writer.files.get(ATLAS_KEY))
    expect(atlas.strays).toHaveLength(2)
  })

  it('a pending flush that fails leaves the batch alone, and waits as after a failed tick', async () => {
    const world = fakeWorld({ store: [strayNote(1)] })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: strayNote(1) }]))
    world.clock.advanceSec(10)
    world.store.push(strayNote(2))
    await handler(esmEvent([{ value: strayNote(2) }])) // deferred
    world.broken.strays = true

    world.clock.advanceSec(50)
    await handler(esmEvent([{ value: unrelated(1) }]))
    const retryAt = new Date(world.clock.now + 60_000).toISOString()
    expect((await world.markers.get(ATLAS_MARKER))?.retryAt).toBe(retryAt)
    expect(world.logs.at(-1)).toMatchObject({ level: 'error', msg: 'flush failed', page: 'atlas', retryAt })

    world.broken.strays = false
    world.clock.advanceSec(59)
    await handler(esmEvent([{ value: unrelated(2) }]))
    expect(world.loads.strays).toBe(2)
    world.clock.advanceSec(1)
    await handler(esmEvent([{ value: unrelated(3) }]))
    expect(world.loads.strays).toBe(3)
    expect(await world.markers.listPending()).toEqual([])
    expect(world.logs).toContainEqual(
      expect.objectContaining({ msg: 'atlas strays regenerated', trigger: 'kafka', strays: 2 }),
    )
  })

  it('zone-scrubs stray coordinates on the live path (PRD §4.6)', async () => {
    const zone = {
      id: 'f2b7c1e2-0000-4000-8000-000000000001',
      name: 'home',
      center: { lat: 37.7833, lon: -122.4021 },
      radiusM: 150,
      kind: 'home' as const,
    }
    const world = fakeWorld({ store: [strayNote(1)], zones: [zone] })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: strayNote(1) }]))

    const atlas = atlasSchema.parse(world.writer.files.get(ATLAS_KEY))
    expect(atlas.strays[0]!.coords).toBeNull()
    expect(JSON.stringify(atlas)).not.toContain('37.7833')
  })

  it("a trip literally named '__atlas__' is just a trip — no sentinel collision", async () => {
    // The atlas debounce marker lives on its own ledger pk (ATLAS/PUBLISH),
    // so no tripId — not even this one — can shadow it or be misrouted to
    // stray regeneration instead of its own trip page.
    const weird = '__atlas__'
    const seed = [
      makeEnvelope({ eventId: eid(50), type: 'trip_start', tripId: weird, text: 'Weird · Jul 2026', createdAt: at(0) }),
      makeEnvelope({ eventId: eid(51), type: 'note', tripId: weird, text: 'still a trip', createdAt: at(10) }),
    ]
    const world = fakeWorld({ store: seed })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: seed[1]! }]))

    expect(world.dataWrites(weird)).toHaveLength(1) // its trip page regenerated
    expect((await world.markers.get({ tripId: weird }))?.headEventId).toBe(eid(51)) // trip marker row
    expect(await world.markers.get(ATLAS_MARKER)).toBeUndefined() // atlas marker untouched
    const atlas = atlasSchema.parse(world.writer.files.get(ATLAS_KEY))
    expect(atlas.trips.map((t) => t.id)).toEqual([weird]) // publishTrip's upsert, not strays
  })

  it('a mixed batch regenerates the touched trip AND the strays', async () => {
    const tripSeed = [
      makeEnvelope({ eventId: eid(1), type: 'trip_start', tripId: TRIP, text: 'Mix · Jul 2026', createdAt: at(0) }),
      makeEnvelope({ eventId: eid(2), type: 'note', tripId: TRIP, text: 'tripped', createdAt: at(10) }),
    ]
    const world = fakeWorld({ store: [...tripSeed, strayNote(1)] })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: tripSeed[1]! }, { value: strayNote(1) }]))

    expect(world.dataWrites(TRIP)).toHaveLength(1)
    const atlas = atlasSchema.parse(world.writer.files.get(ATLAS_KEY))
    expect(atlas.trips.map((t) => t.id)).toEqual([TRIP]) // publishTrip's upsert
    expect(atlas.strays.map((s) => s.eventId)).toEqual([eid(101)])
  })
})
