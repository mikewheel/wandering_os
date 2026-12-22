import { describe, expect, it } from 'vitest'
import type { Envelope } from '@wos/shared'
import { ATLAS_KEY, TRIPS_INDEX_KEY, atlasSchema, publishTrip, tripsIndexSchema } from '@wos/publisher'
import { FLUSH_PENDING_EVENT, createLivePublisherHandler } from '../src/live.js'
import { at, eid, esmEvent, fakeWorld, makeEnvelope, type FakeWorld } from './helpers.js'

const TRIP = 'test-live-trip-delete'
const OTHER = 'test-live-trip-kept'

/** A trip with a start, a fix, a photo and a note. `base` keeps the event ids of two trips apart. */
const seed = (tripId = TRIP, base = 0): Envelope[] => [
  makeEnvelope({ eventId: eid(base + 1), type: 'trip_start', tripId, text: 'Maine', createdAt: at(0) }),
  makeEnvelope({
    eventId: eid(base + 2),
    type: 'location_stream',
    tripId,
    createdAt: at(60),
    meta: { lat: 44.3876, lon: -68.2039 },
  }),
  makeEnvelope({ eventId: eid(base + 3), type: 'photo', tripId, text: 'harbor', createdAt: at(90), meta: { s3Key: 'k' } }),
  makeEnvelope({ eventId: eid(base + 4), type: 'note', tripId, text: 'coffee', createdAt: at(120) }),
]

const deletion = (n = 50) =>
  makeEnvelope({ eventId: eid(n), type: 'trip_delete', tripId: TRIP, createdAt: at(600) })

const wildcard = { path: `/trips/${TRIP}/*`, reference: `trip-delete-${TRIP}` }

/** The trip's page, with a photo the CDN serves, in the index and the atlas next to another trip. */
async function published(world: FakeWorld) {
  const handler = createLivePublisherHandler(world.deps)
  await handler(esmEvent([{ value: seed()[3]! }, { value: seed(OTHER, 100)[3]! }]))
  await world.writer.putJson(`trips/${TRIP}/assets/${eid(3)}.jpg`, 'jpeg', 'immutable')
  expect(world.dataWrites(TRIP)).toHaveLength(1)
  expect(tripsIndexSchema.parse(world.writer.files.get(TRIPS_INDEX_KEY)).trips.map((t) => t.id).sort()).toEqual(
    [OTHER, TRIP].sort(),
  )
  return handler
}

/** The tombstone on the trip's STATE row (shared/src/tripTombstones.ts), which the shared rule reads. */
function recordTombstone(world: FakeWorld) {
  world.states.set(TRIP, { ...world.states.get(TRIP), deletedAt: at(600), visibility: 'hidden' })
}

/**
 * What the graph-writer does before it forwards the trip_delete: the trip's
 * tombstone, which withholds it, and the trip's removal from the graph.
 */
function deleteInLedgerAndGraph(world: FakeWorld) {
  recordTombstone(world)
  for (let i = world.store.length - 1; i >= 0; i -= 1) {
    if (world.store[i]!.tripId === TRIP) world.store.splice(i, 1)
  }
}

const tripFiles = (world: FakeWorld) => [...world.writer.files.keys()].filter((key) => key.startsWith(`trips/${TRIP}/`))
const indexIds = (world: FakeWorld) =>
  tripsIndexSchema.parse(world.writer.files.get(TRIPS_INDEX_KEY)).trips.map((t) => t.id)
const atlasIds = (world: FakeWorld) => atlasSchema.parse(world.writer.files.get(ATLAS_KEY)).trips.map((t) => t.id)

describe('trip_delete on the live path', () => {
  it('duplicate delivery: the takedown finds nothing and the invalidation reuses its reference', async () => {
    const world = fakeWorld({ store: [...seed(), ...seed(OTHER, 100)] })
    const handler = await published(world)
    deleteInLedgerAndGraph(world)
    const batch = esmEvent([{ value: deletion() }])

    await handler(batch)
    const writes = world.writer.puts.length
    await handler(batch)

    expect(world.writer.puts).toHaveLength(writes)
    expect(world.invalidations).toEqual([wildcard, wildcard])
    const takedowns = world.logs.filter((line) => line.msg === 'deleted — takedown enforced, no page regenerated')
    expect(takedowns.map((line) => [line.reason, line.deletedObjects])).toEqual([
      ['deleted', 3],
      ['deleted', 0],
    ])
  })

  it('takes the page down at once, inside the debounce window, with one wildcard invalidation', async () => {
    const world = fakeWorld({ store: [...seed(), ...seed(OTHER, 100)] })
    const handler = await published(world)
    world.clock.advanceSec(5)
    deleteInLedgerAndGraph(world)

    await handler(esmEvent([{ value: deletion() }]))

    expect(tripFiles(world)).toEqual([])
    expect(indexIds(world)).toEqual([OTHER])
    expect(atlasIds(world)).toEqual([OTHER])
    expect(world.invalidations).toEqual([wildcard])
    expect(world.dataWrites(TRIP)).toHaveLength(1)
    expect(world.loads.trips).toEqual([TRIP, OTHER])
  })

  it('removes the CDN copies after the files are gone', async () => {
    const world = fakeWorld({ store: [...seed(), ...seed(OTHER, 100)] })
    await published(world)
    deleteInLedgerAndGraph(world)
    const left: string[][] = []
    const watching = createLivePublisherHandler({
      ...world.deps,
      invalidate: async (path, reference) => {
        left.push(tripFiles(world))
        await world.deps.invalidate(path, reference)
      },
    })

    await watching(esmEvent([{ value: deletion() }]))
    expect(left).toEqual([[]])
  })

  it("removes the trip's voice notes and videos with the page, posters included", async () => {
    const voiceNote = makeEnvelope({
      eventId: eid(5), type: 'audio', tripId: TRIP, text: 'Sound of rain', createdAt: at(140),
      meta: { s3Key: 'assets/rain.m4a' },
    })
    const video = makeEnvelope({
      eventId: eid(6), type: 'video', tripId: TRIP, text: 'Ferry leaving', createdAt: at(150),
      meta: { s3Key: 'assets/ferry.mp4', mime: 'video/mp4' },
    })
    const world = fakeWorld({ store: [...seed(), voiceNote, video, ...seed(OTHER, 100)] })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: video }, { value: seed(OTHER, 100)[3]! }]))
    expect(tripFiles(world).filter((key) => key.includes('/assets/')).sort()).toEqual([
      `trips/${TRIP}/assets/${eid(5)}.m4a`,
      `trips/${TRIP}/assets/${eid(6)}.jpg`,
      `trips/${TRIP}/assets/${eid(6)}.mp4`,
      `trips/${TRIP}/assets/${eid(6)}.thumb.jpg`,
    ])
    deleteInLedgerAndGraph(world)

    await handler(esmEvent([{ value: deletion() }]))

    expect(tripFiles(world)).toEqual([])
    expect(world.writer.files.has(`trips/${OTHER}/data.json`)).toBe(true)
    // one wildcard path covers every file of the trip
    expect(world.invalidations).toEqual([wildcard])
  })

  it('later records of the trip write nothing', async () => {
    const world = fakeWorld({ store: [...seed(), ...seed(OTHER, 100)] })
    const handler = await published(world)
    deleteInLedgerAndGraph(world)
    await handler(esmEvent([{ value: deletion() }]))
    const writes = world.writer.puts.length

    const later = [
      makeEnvelope({ eventId: eid(60), type: 'note', tripId: TRIP, text: 'from the outbox', createdAt: at(700) }),
      makeEnvelope({ eventId: eid(61), type: 'trip_end', tripId: TRIP, createdAt: at(800) }),
      makeEnvelope({
        eventId: eid(62),
        type: 'stay',
        tripId: TRIP,
        createdAt: at(60),
        tzOffsetMin: null,
        meta: { lat: 44.3876, lon: -68.2039, start: at(60), end: at(1000), durationMin: 16 },
      }),
      makeEnvelope({
        eventId: eid(63),
        type: 'event_edit',
        tripId: TRIP,
        text: 'better coffee',
        createdAt: at(900),
        meta: { targetEventId: eid(4) },
      }),
      { schema: 'live_stats.v1', tripId: TRIP, windowEnd: at(950), kmSoFar: 3.2, events: 5 },
    ]
    for (const record of later) await handler(esmEvent([{ value: record }]))
    world.clock.advanceSec(120)
    await handler(FLUSH_PENDING_EVENT)

    expect(world.writer.puts).toHaveLength(writes)
    expect(tripFiles(world)).toEqual([])
    expect(indexIds(world)).toEqual([OTHER])
    expect(atlasIds(world)).toEqual([OTHER])
    expect(world.invalidations).toEqual([wildcard])
  })

  it('a tick does not bring back a page that was pending when the trip was deleted', async () => {
    const world = fakeWorld({ store: [...seed(), ...seed(OTHER, 100)] })
    const handler = await published(world)
    // a note inside the window leaves the page pending
    world.clock.advanceSec(10)
    const note = makeEnvelope({ eventId: eid(70), type: 'note', tripId: TRIP, text: 'pending', createdAt: at(300) })
    world.store.push(note)
    await handler(esmEvent([{ value: note }]))
    expect(await world.markers.listPending()).toEqual([{ tripId: TRIP }])
    // A batch of the trip marks the page pending again while the delete is
    // handled, so the delete's marker write is lost and the page stays pending.
    deleteInLedgerAndGraph(world)
    const racing = createLivePublisherHandler({
      ...world.deps,
      invalidate: async (path, reference) => {
        await world.markers.markPending({ tripId: TRIP }, new Date(world.clock.now).toISOString())
        await world.deps.invalidate(path, reference)
      },
    })
    await racing(esmEvent([{ value: deletion() }]))
    expect(await world.markers.listPending()).toEqual([{ tripId: TRIP }])
    const writes = world.writer.puts.length

    world.clock.advanceSec(120)
    await handler(FLUSH_PENDING_EVENT)

    expect(world.writer.puts).toHaveLength(writes)
    expect(tripFiles(world)).toEqual([])
    expect(await world.markers.listPending()).toEqual([])
    expect(world.loads.trips.filter((id) => id === TRIP)).toHaveLength(1)
  })

  it('in a batch with other events, of the trip and of another trip', async () => {
    const world = fakeWorld({ store: [...seed(), ...seed(OTHER, 100)] })
    const handler = await published(world)
    world.clock.advanceSec(5)
    const otherNote = makeEnvelope({ eventId: eid(180), type: 'note', tripId: OTHER, text: 'still here', createdAt: at(400) })
    world.store.push(otherNote)
    const lastOfTrip = seed()[3]!
    deleteInLedgerAndGraph(world)

    await handler(esmEvent([{ value: lastOfTrip }, { value: deletion() }, { value: otherNote }]))

    expect(tripFiles(world)).toEqual([])
    expect(indexIds(world)).toEqual([OTHER])
    expect(world.invalidations).toEqual([wildcard])
    // the other trip is inside its window: debounced, not taken down
    expect(world.writer.files.has(`trips/${OTHER}/data.json`)).toBe(true)
    expect(await world.markers.listPending()).toEqual([{ tripId: OTHER }])
  })

  it('a trip that never had a page: nothing to take down, one invalidation', async () => {
    const world = fakeWorld({ store: seed(OTHER, 100) })
    const handler = createLivePublisherHandler(world.deps)
    recordTombstone(world)

    await handler(esmEvent([{ value: deletion() }]))

    expect(world.writer.puts).toEqual([])
    expect(world.invalidations).toEqual([wildcard])
  })

  it('takes down a page the final pass built for a trip whose trip_start is not stored', async () => {
    // With STATE rows, the handler waits for a trip's trip_start before its first page.
    const world = fakeWorld({ store: seed().slice(1), states: {} })
    // POST /v1/trips/{tripId}/publish or `just publish` built it, so the live path has no marker
    await publishTrip(TRIP, world.deps.publish)
    expect(tripFiles(world)).not.toEqual([])
    expect(indexIds(world)).toEqual([TRIP])
    deleteInLedgerAndGraph(world)

    await createLivePublisherHandler(world.deps)(esmEvent([{ value: deletion() }]))

    expect(tripFiles(world)).toEqual([])
    expect(indexIds(world)).toEqual([])
    expect(atlasIds(world)).toEqual([])
    expect(world.invalidations).toEqual([wildcard])
    expect(world.logs.map((line) => line.msg)).not.toContain('waiting for trip_start')
  })
})
