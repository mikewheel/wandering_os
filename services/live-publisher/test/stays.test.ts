import { describe, expect, it } from 'vitest'
import type { PrivacyZone } from '@wos/shared'
import { dataJsonSchema, liveJsonSchema } from '@wos/publisher'
import { createLivePublisherHandler } from '../src/live.js'
import { at, eid, esmEvent, fakeWorld, makeEnvelope, type FakeWorld } from './helpers.js'

/**
 * Flink closes the last stay when it sees trip_end, so its record arrives
 * seconds after the final page was written and before the graph has it.
 */
const TRIP = 'test-live-stays-1'

const seed = () => [
  makeEnvelope({ eventId: eid(1), type: 'trip_start', tripId: TRIP, text: 'Stays', createdAt: at(0) }),
  makeEnvelope({ eventId: eid(2), type: 'location_stream', tripId: TRIP, createdAt: at(60), meta: { lat: 37.78, lon: -122.4 } }),
  makeEnvelope({ eventId: eid(3), type: 'note', tripId: TRIP, text: 'hello', createdAt: at(130) }),
]
const end = makeEnvelope({ eventId: eid(9), type: 'trip_end', tripId: TRIP, createdAt: at(4000) })
const stay = (n: number, startSec: number) =>
  makeEnvelope({
    eventId: eid(n), type: 'stay', tripId: TRIP, createdAt: at(startSec),
    meta: { lat: 37.78, lon: -122.4, durationMin: 30 },
  })

const page = (world: FakeWorld) => ({
  data: dataJsonSchema.parse(world.writer.files.get(`trips/${TRIP}/data.json`)),
  live: liveJsonSchema.parse(world.writer.files.get(`trips/${TRIP}/live.json`)),
})

describe('a stay on the derived topic', () => {
  it('is published at once, before the graph has it, and the page stays archived', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: end }]))
    world.clock.advanceSec(5)
    await handler(esmEvent([{ value: stay(20, 2000) }]))

    const { data, live } = page(world)
    expect(data.stays).toEqual([
      { coords: [-122.4, 37.78], start: at(2000), end: at(3800), durationMin: 30 },
    ])
    expect(live.status).toBe('archived')
    expect(data.trip.endedAt).toBe(at(4000))
  })

  it('appears once, in time order, when the graph has it too', async () => {
    const world = fakeWorld({ store: [...seed(), stay(21, 3000)] })
    const handler = createLivePublisherHandler(world.deps)
    const message = { value: stay(20, 500) }
    await handler(esmEvent([message, message, { value: stay(21, 3000) }]))
    expect(page(world).data.stays.map((s) => s.start)).toEqual([at(500), at(3000)])
  })

  it('passes through the zone scrub', async () => {
    const zone: PrivacyZone = {
      id: 'z', name: 'hotel', kind: 'lodging', center: { lat: 37.78, lon: -122.4 }, radiusM: 100,
    }
    const world = fakeWorld({ store: seed(), zones: [zone] })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: stay(20, 500) }]))
    expect(page(world).data.stays).toEqual([])
  })

  it('without a position publishes the page without it', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: { ...stay(20, 500), meta: {} } }]))
    expect(page(world).data.stays).toEqual([])
  })

  describe('behind a deleted fix', () => {
    const deletion = (target: string) =>
      makeEnvelope({ eventId: eid(40), type: 'event_delete', tripId: TRIP, createdAt: at(3000), meta: { targetEventId: target } })

    it('is not published after the graph-writer dropped it', async () => {
      // The graph-writer removed the fix, kept its capture time and forwarded the stay it dropped.
      const [start, fix, note] = seed()
      const world = fakeWorld({ store: [start!, note!] })
      await world.revisions.record(deletion(fix!.eventId))
      await world.revisions.recordDeletedFix(TRIP, fix!.eventId, Date.parse(fix!.createdAt))
      await createLivePublisherHandler(world.deps)(esmEvent([{ value: stay(20, 30) }]))
      expect(page(world).data.stays).toEqual([])
    })

    it('is not published while the graph still has the fix', async () => {
      const world = fakeWorld({ store: [...seed(), stay(20, 30)] })
      await world.revisions.record(deletion(seed()[1]!.eventId))
      await createLivePublisherHandler(world.deps)(esmEvent([{ value: stay(20, 30) }]))
      expect(page(world).data.stays).toEqual([])
    })
  })

  it('a debounced or stats-only batch does not forget that the trip ended', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: end }]))
    world.clock.advanceSec(60)
    await handler(esmEvent([{ value: seed()[2]! }]))
    expect(page(world).live.status).toBe('archived')
    world.clock.advanceSec(60)
    await handler(esmEvent([{ value: seed()[2]! }]))
    expect(page(world).live.status).toBe('archived')
  })
})
