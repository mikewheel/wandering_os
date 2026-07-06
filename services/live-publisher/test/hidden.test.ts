import { describe, expect, it } from 'vitest'
import { createLivePublisherHandler } from '../src/live.js'
import { at, eid, esmEvent, fakeWorld, makeEnvelope } from './helpers.js'

const TRIP = 'test-live-hidden-1'

const seed = () => [
  makeEnvelope({ eventId: eid(1), type: 'trip_start', tripId: TRIP, text: 'Hidden · Jul 2026', createdAt: at(0) }),
  makeEnvelope({ eventId: eid(2), type: 'location_stream', tripId: TRIP, createdAt: at(60), meta: { lat: 37.7833, lon: -122.4021 } }),
  makeEnvelope({ eventId: eid(3), type: 'note', tripId: TRIP, text: 'still capturing', createdAt: at(90) }),
]

/**
 * UNPUBLISH plan step 3, duplicate-delivery discipline (CLAUDE.md / PRD §5.5):
 * a hidden trip replayed through the live-publisher must produce ZERO web
 * writes — Kafka will re-deliver, `just replay` will re-produce, and none of
 * it may resurrect a taken-down page. Capture continues while hidden (DELETE
 * is a web-visibility verb, not a trip-lifecycle verb), so live events for a
 * hidden trip are the NORMAL case, not an edge case.
 */
describe('live-publisher honors the hidden overlay', () => {
  it('a hidden trip replayed through the consumer produces zero web writes', async () => {
    const world = fakeWorld({ store: seed(), hidden: [TRIP] })
    const handler = createLivePublisherHandler(world.deps)
    const batch = esmEvent([{ value: seed()[2]! }])

    await handler(batch)
    await handler(batch) // duplicate delivery — still nothing
    expect(world.writer.puts).toHaveLength(0)
  })

  it('self-heals: residual page objects are deleted, not regenerated', async () => {
    const world = fakeWorld({ store: seed(), hidden: [TRIP] })
    await world.writer.putJson(`trips/${TRIP}/data.json`, { stale: true }, 'public, max-age=30')
    world.writer.puts.length = 0 // forget the seeding write

    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: seed()[2]! }]))

    expect(world.writer.files.has(`trips/${TRIP}/data.json`)).toBe(false)
    expect(world.writer.puts).toHaveLength(0)
  })

  it('even trip_start/trip_end (debounce bypass) cannot resurrect a hidden trip', async () => {
    const store = [
      ...seed(),
      makeEnvelope({ eventId: eid(4), type: 'trip_end', tripId: TRIP, createdAt: at(120) }),
    ]
    const world = fakeWorld({ store, hidden: [TRIP] })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: store.at(-1)! }]))
    expect(world.writer.puts).toHaveLength(0)
  })

  it('hidden trips still debounce: a burst of events does not re-run the takedown sweep', async () => {
    const world = fakeWorld({ store: seed(), hidden: [TRIP] })
    const handler = createLivePublisherHandler(world.deps)

    await handler(esmEvent([{ value: seed()[2]! }]))
    await handler(esmEvent([{ value: seed()[2]! }])) // inside the 45 s window
    expect(world.writer.deletes).toHaveLength(1)

    world.clock.advanceSec(60) // window elapses → the sweep may run again
    await handler(esmEvent([{ value: seed()[2]! }]))
    expect(world.writer.deletes).toHaveLength(2)
  })

  it('a visible trip is untouched by the guard', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: seed()[2]! }]))
    expect(world.dataWrites(TRIP)).toHaveLength(1)
    expect(world.writer.deletes).toHaveLength(0)
  })
})
