import { describe, expect, it } from 'vitest'
import { FLUSH_PENDING_EVENT, createLivePublisherHandler } from '../src/live.js'
import { at, eid, esmEvent, fakeWorld, makeEnvelope } from './helpers.js'

const TRIP = 'test-live-dup-1'

const seed = () => [
  makeEnvelope({ eventId: eid(1), type: 'trip_start', tripId: TRIP, text: 'Dup · Jul 2026', createdAt: at(0) }),
  makeEnvelope({ eventId: eid(2), type: 'location_stream', tripId: TRIP, createdAt: at(60), meta: { lat: 37.7833, lon: -122.4021 } }),
  makeEnvelope({ eventId: eid(3), type: 'note', tripId: TRIP, text: 'once', createdAt: at(90) }),
]

/**
 * Every consumer ships a duplicate-delivery test before its handler logic
 * (CLAUDE.md / PRD §5.5): at-least-once delivery means the same batch WILL
 * come around again.
 */
describe('live-publisher duplicate delivery is a no-op', () => {
  it('the same batch delivered twice regenerates once', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    const batch = esmEvent([{ value: seed()[2]! }])

    await handler(batch)
    await handler(batch) // redelivery lands inside the debounce window
    expect(world.dataWrites(TRIP)).toHaveLength(1)
  })

  it('a batch redelivered inside the window costs one rebuild with identical bytes on a tick', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    const batch = esmEvent([{ value: seed()[2]! }])

    await handler(batch)
    await handler(batch) // skipped and marked pending, like a batch with a new event
    world.clock.advanceSec(60)
    await handler(FLUSH_PENDING_EVENT)
    await handler(FLUSH_PENDING_EVENT)

    const writes = world.dataWrites(TRIP)
    expect(writes).toHaveLength(2)
    expect(JSON.stringify(writes[1])).toBe(JSON.stringify(writes[0]))
    expect(await world.markers.listPending()).toEqual([])
  })

  it('a duplicated trip_end batch overwrites with identical bytes', async () => {
    const store = [
      ...seed(),
      makeEnvelope({ eventId: eid(4), type: 'trip_end', tripId: TRIP, createdAt: at(120) }),
    ]
    const world = fakeWorld({ store })
    const handler = createLivePublisherHandler(world.deps)
    const batch = esmEvent([{ value: store.at(-1)! }])

    await handler(batch)
    await handler(batch) // bypasses the debounce both times…
    const writes = world.dataWrites(TRIP)
    expect(writes).toHaveLength(2) // …but the overwrite is byte-identical
    expect(JSON.stringify(writes[0])).toBe(JSON.stringify(writes[1]))
  })
})
