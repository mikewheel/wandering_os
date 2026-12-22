import { describe, expect, it } from 'vitest'
import { liveJsonSchema } from '@wos/publisher'
import { createLivePublisherHandler, debounceSecFromEnv } from '../src/live.js'
import { at, eid, esmEvent, fakeWorld, makeEnvelope } from './helpers.js'

const TRIP = 'test-live-1'

const seed = () => [
  makeEnvelope({ eventId: eid(1), type: 'trip_start', tripId: TRIP, text: 'Live · Jul 2026', createdAt: at(0) }),
  makeEnvelope({ eventId: eid(2), type: 'location_stream', tripId: TRIP, createdAt: at(60), meta: { lat: 37.7833, lon: -122.4021 } }),
  makeEnvelope({ eventId: eid(3), type: 'note', tripId: TRIP, text: 'day one', createdAt: at(90) }),
]

describe('live-publisher debounce (PRD §9.3: 45 s, §16.7 lever)', () => {
  it('a burst of events regenerates once; the window re-opens after the debounce', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)

    // one batch, many events for the same trip → exactly one regeneration
    await handler(esmEvent(seed().map((value) => ({ value }))))
    expect(world.dataWrites(TRIP)).toHaveLength(1)

    // 10 s later — inside the window → skipped
    world.clock.advanceSec(10)
    world.store.push(
      makeEnvelope({ eventId: eid(4), type: 'note', tripId: TRIP, text: 'more', createdAt: at(120) }),
    )
    await handler(esmEvent([{ value: world.store.at(-1)! }]))
    expect(world.dataWrites(TRIP)).toHaveLength(1)

    // 50 s after the first publish — window elapsed → regenerates
    world.clock.advanceSec(40)
    await handler(esmEvent([{ value: world.store.at(-1)! }]))
    expect(world.dataWrites(TRIP)).toHaveLength(2)

    // the regenerated page includes the event the debounced batch carried
    const latest = world.dataWrites(TRIP).at(-1) as { events: { id: string }[] }
    expect(latest.events.some((e) => e.id === eid(4))).toBe(true)
  })

  it('a debounced batch marks the trip pending, and the next rebuild clears the mark', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    const marker = () => world.markers.get({ tripId: TRIP })
    const batch = esmEvent([{ value: seed()[2]! }])

    await handler(batch)
    expect((await marker())?.pendingSince).toBeUndefined()

    world.clock.advanceSec(10)
    await handler(batch) // skipped
    const skippedAt = new Date(world.clock.now).toISOString()
    expect((await marker())?.pendingSince).toBe(skippedAt)
    expect(await world.markers.listPending()).toEqual([{ tripId: TRIP }])

    world.clock.advanceSec(10)
    await handler(batch) // skipped again: the mark keeps the time of the first skip
    expect((await marker())?.pendingSince).toBe(skippedAt)

    world.clock.advanceSec(30) // 50 s after the rebuild
    await handler(batch)
    expect(world.dataWrites(TRIP)).toHaveLength(2)
    expect((await marker())?.pendingSince).toBeUndefined()
    expect(await world.markers.listPending()).toEqual([])
  })

  it('a rebuild that bypasses the debounce clears the mark too', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: seed()[2]! }]))
    world.clock.advanceSec(10)
    await handler(esmEvent([{ value: seed()[2]! }])) // skipped
    expect(await world.markers.listPending()).toEqual([{ tripId: TRIP }])

    world.clock.advanceSec(5)
    const end = makeEnvelope({ eventId: eid(9), type: 'trip_end', tripId: TRIP, createdAt: at(150) })
    world.store.push(end)
    await handler(esmEvent([{ value: end }]))
    expect(await world.markers.listPending()).toEqual([])
  })

  it('takes over a marker row written before rev existed', async () => {
    const world = fakeWorld({ store: seed() })
    world.markers.rows.set(`TRIP#${TRIP}`, {
      lastPublishedAt: new Date(world.clock.now - 60_000).toISOString(),
      headEventId: eid(2),
    })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: seed()[2]! }]))

    expect(await world.markers.get({ tripId: TRIP })).toEqual({
      lastPublishedAt: new Date(world.clock.now).toISOString(),
      headEventId: eid(3),
      rev: 1,
    })
  })

  it('trip_end bypasses the debounce and archives the page', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)

    await handler(esmEvent(seed().map((value) => ({ value }))))
    const live1 = liveJsonSchema.parse(world.writer.files.get(`trips/${TRIP}/live.json`))
    expect(live1.status).toBe('live')

    world.clock.advanceSec(5) // still inside the window
    const end = makeEnvelope({ eventId: eid(9), type: 'trip_end', tripId: TRIP, createdAt: at(150) })
    world.store.push(end)
    await handler(esmEvent([{ value: end }]))

    expect(world.dataWrites(TRIP)).toHaveLength(2)
    const live2 = liveJsonSchema.parse(world.writer.files.get(`trips/${TRIP}/live.json`))
    expect(live2.status).toBe('archived')
    const data = world.dataWrites(TRIP).at(-1) as { trip: { status: string; endedAt: string } }
    expect(data.trip.status).toBe('archived')
    expect(data.trip.endedAt).toBe(at(150))
  })

  it('trip_start bypasses the debounce too', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: seed()[2]! }]))
    world.clock.advanceSec(5)
    await handler(esmEvent([{ value: seed()[0]! }]))
    expect(world.dataWrites(TRIP)).toHaveLength(2)
  })

  it('WOS_DEBOUNCE_SEC drives the window (kill-switch lever §16.7 #2)', () => {
    expect(debounceSecFromEnv({})).toBe(45)
    expect(debounceSecFromEnv({ WOS_DEBOUNCE_SEC: '300' })).toBe(300)
    expect(debounceSecFromEnv({ WOS_DEBOUNCE_SEC: '0' })).toBe(0)
    expect(debounceSecFromEnv({ WOS_DEBOUNCE_SEC: 'nonsense' })).toBe(45)
    expect(debounceSecFromEnv({ WOS_DEBOUNCE_SEC: '-3' })).toBe(45)
  })

  it('a zero debounce regenerates on every batch', async () => {
    const world = fakeWorld({ store: seed(), debounceSec: 0 })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: seed()[2]! }]))
    await handler(esmEvent([{ value: seed()[2]! }]))
    expect(world.dataWrites(TRIP)).toHaveLength(2)
  })
})
