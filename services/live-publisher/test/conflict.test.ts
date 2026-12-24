import { describe, expect, it } from 'vitest'
import { atlasSchema, ATLAS_KEY, liveJsonSchema } from '@wos/publisher'
import { createLivePublisherHandler } from '../src/live.js'
import { ATLAS_MARKER } from '../src/markers.js'
import { at, eid, esmEvent, fakeWorld, makeEnvelope, type FakeWorld } from './helpers.js'

const TRIP = 'test-live-conflict-1'

const seed = () => [
  makeEnvelope({ eventId: eid(1), type: 'trip_start', tripId: TRIP, text: 'Conflict', createdAt: at(0) }),
  makeEnvelope({ eventId: eid(2), type: 'note', tripId: TRIP, text: 'first', createdAt: at(30) }),
]

const strayNote = (n: number) =>
  makeEnvelope({
    eventId: eid(100 + n),
    type: 'note',
    tripId: null,
    text: `stray ${n}`,
    createdAt: at(n * 30),
    meta: { lat: 37.7833, lon: -122.4021 },
  })

/** An envelope that touches no page: outside a trip, and of a type that is never published. */
const unrelated = (n: number) =>
  makeEnvelope({
    eventId: eid(180 + n),
    type: 'location_stream',
    tripId: null,
    createdAt: at(600 + n),
    meta: { lat: 37.7, lon: -122.4 },
  })

const strayIds = (world: FakeWorld): string[] =>
  atlasSchema.parse(world.writer.files.get(ATLAS_KEY)).strays.map((stray) => stray.eventId)

const nowIso = (world: FakeWorld): string => new Date(world.clock.now).toISOString()

/**
 * A rebuild writes its marker only if the row is unchanged since the rebuild
 * read it. Each case changes the row while a rebuild is loading its data.
 */
describe('a marker that changes while its page is rebuilt', () => {
  it('leaves the trip pending, and keeps the trip end and statistics of the batch', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: seed()[1]! }]))
    const firstRebuild = nowIso(world)

    world.clock.advanceSec(60)
    const end = makeEnvelope({ eventId: eid(9), type: 'trip_end', tripId: TRIP, createdAt: at(200) })
    const stats = { schema: 'live_stats.v1', tripId: TRIP, windowEnd: at(180), km: 3.2 }
    world.duringNextLoad(async () => {
      await world.markers.markPending({ tripId: TRIP }, nowIso(world)) // another writer
    })
    await handler(esmEvent([{ value: end }, { value: stats }]))

    // the page is written, and the marker does not call it current
    expect(liveJsonSchema.parse(world.writer.files.get(`trips/${TRIP}/live.json`)).status).toBe(
      'archived',
    )
    expect(await world.markers.get({ tripId: TRIP })).toMatchObject({
      lastPublishedAt: firstRebuild,
      pendingSince: nowIso(world),
      endedAt: at(200),
      stats: { windowEnd: at(180), km: 3.2 },
    })
    expect(await world.markers.listPending()).toEqual([{ tripId: TRIP }])
    expect(world.logs).toContainEqual(
      expect.objectContaining({ level: 'info', msg: 'rebuild left pending', tripId: TRIP }),
    )
  })

  it('two batches that rebuild the strays at once leave the homepage pending', async () => {
    const world = fakeWorld({ store: [strayNote(1)] })
    const handler = createLivePublisherHandler(world.deps)
    world.duringNextLoad(async () => {
      // a batch from another partition brings a second stray and finishes first
      world.store.push(strayNote(2))
      await handler(esmEvent([{ value: strayNote(2) }]))
    })
    await handler(esmEvent([{ value: strayNote(1) }]))

    // the slower batch wrote last, from the older snapshot
    expect(strayIds(world)).toEqual([eid(101)])
    expect((await world.markers.get(ATLAS_MARKER))?.pendingSince).toBeDefined()
    expect(world.logs).toContainEqual(
      expect.objectContaining({ msg: 'rebuild left pending', page: 'atlas' }),
    )

    world.clock.advanceSec(50)
    await handler(esmEvent([{ value: unrelated(1) }]))
    expect(strayIds(world)).toEqual([eid(101), eid(102)])
    expect((await world.markers.get(ATLAS_MARKER))?.pendingSince).toBeUndefined()
  })

  it('a stray deferred while the strays are being rebuilt keeps the homepage pending', async () => {
    const world = fakeWorld({ store: [strayNote(1)] })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: strayNote(1) }]))

    world.clock.advanceSec(5)
    world.store.push(strayNote(2))
    await handler(esmEvent([{ value: strayNote(2) }])) // deferred: the homepage is pending

    // A delete rebuilds at once. While it loads, a third stray arrives inside
    // the window and is deferred as well.
    world.clock.advanceSec(4)
    const removal = makeEnvelope({
      eventId: eid(190),
      type: 'event_delete',
      tripId: null,
      createdAt: at(300),
      meta: { targetEventId: eid(101) },
    })
    await world.revisions.record(removal)
    world.duringNextLoad(async () => {
      world.store.push(strayNote(3))
      await handler(esmEvent([{ value: strayNote(3) }]))
    })
    await handler(esmEvent([{ value: removal }]))

    expect(strayIds(world)).toEqual([eid(102)])
    expect((await world.markers.get(ATLAS_MARKER))?.pendingSince).toBeDefined()

    world.clock.advanceSec(50)
    await handler(esmEvent([{ value: unrelated(1) }]))
    expect(strayIds(world)).toEqual([eid(102), eid(103)])
    expect((await world.markers.get(ATLAS_MARKER))?.pendingSince).toBeUndefined()
  })

  it('flushes a homepage row that an earlier version left pending without rev', async () => {
    const world = fakeWorld({ store: [strayNote(1)] })
    world.markers.rows.set('ATLAS', {
      lastPublishedAt: new Date(world.clock.now - 60_000).toISOString(),
      pendingSince: new Date(world.clock.now - 50_000).toISOString(),
    })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: unrelated(1) }]))

    expect(strayIds(world)).toEqual([eid(101)])
    expect(await world.markers.get(ATLAS_MARKER)).toEqual({
      lastPublishedAt: nowIso(world),
      rev: 2, // the claim and the rebuild
    })
  })
})
