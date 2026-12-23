import { describe, expect, it } from 'vitest'
import type { Envelope } from '@wos/shared'
import { createLivePublisherHandler } from '../src/live.js'
import { at, eid, esmEvent, fakeWorld, makeEnvelope } from './helpers.js'

const TRIP = 'test-live-revised'

const seed = (): Envelope[] => [
  makeEnvelope({ eventId: eid(1), type: 'trip_start', tripId: TRIP, text: 'Maine', createdAt: at(0) }),
  makeEnvelope({ eventId: eid(2), type: 'note', tripId: TRIP, text: 'keep', createdAt: at(10) }),
  makeEnvelope({ eventId: eid(3), type: 'photo', tripId: TRIP, text: 'gone', createdAt: at(20), meta: { s3Key: 'k' } }),
  makeEnvelope({ eventId: eid(4), type: 'note', text: 'stray', createdAt: at(30) }),
]
const revision = (n: number, type: 'event_edit' | 'event_delete', target: string, tripId: string | null, text: string | null = null) =>
  makeEnvelope({ eventId: eid(n), type, tripId, text, createdAt: at(60), meta: { targetEventId: target } })

const textsOf = (page: unknown) =>
  (page as { events: { text: string | null }[] }).events.map((event) => event.text)

describe('edits and deletes on the live path', () => {
  it('republishes at once, inside the debounce window', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: seed()[1] }]))
    world.clock.advanceSec(1)

    const change = revision(10, 'event_edit', eid(2), TRIP, 'kept')
    await world.revisions.record(change)
    await handler(esmEvent([{ value: change }]))

    expect(world.dataWrites(TRIP)).toHaveLength(2)
    expect(textsOf(world.dataWrites(TRIP)[1])).toEqual(['Maine', 'kept', 'gone'])
    expect(world.invalidations).toEqual([])
  })

  it('republishes a move at once, with the event at its new time and place', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: seed()[1] }]))
    world.clock.advanceSec(1)

    const place = { lat: 44.3, lon: -68.2 }
    const change = makeEnvelope({
      eventId: eid(14), type: 'event_edit', tripId: TRIP, text: null, createdAt: at(60),
      meta: { targetEventId: eid(2), newCreatedAt: at(25), place },
    })
    // the graph-writer has moved the note before the edit reaches this topic
    world.store.push(change)
    await world.revisions.record(change)
    await handler(esmEvent([{ value: change }]))

    expect(world.dataWrites(TRIP)).toHaveLength(2)
    const { events } = world.dataWrites(TRIP)[1] as {
      events: { id: string; t: string; coords: [number, number] | null }[]
    }
    expect(events.map((event) => [event.id, event.t])).toEqual([
      [eid(1), at(0)],
      [eid(3), at(20)],
      [eid(2), at(25)],
    ])
    expect(events.at(-1)!.coords).toEqual([place.lon, place.lat])
  })

  it('marks the place the route lends an event, until an edit gives it one of its own', async () => {
    const fix = makeEnvelope({
      eventId: eid(5), type: 'location_stream', tripId: TRIP, createdAt: at(5), meta: { lat: 44.31, lon: -68.21 },
    })
    const world = fakeWorld({ store: [...seed(), fix] })
    const handler = createLivePublisherHandler(world.deps)
    const note = () =>
      (world.dataWrites(TRIP).at(-1) as { events: { id: string }[] }).events.find((event) => event.id === eid(2))
    const setPlace = async (n: number, sec: number, place: { lat: number; lon: number } | null) => {
      const change = makeEnvelope({
        eventId: eid(n), type: 'event_edit', tripId: TRIP, text: null, createdAt: at(sec),
        meta: { targetEventId: eid(2), place },
      })
      world.store.push(change)
      await world.revisions.record(change)
      await handler(esmEvent([{ value: change }]))
    }

    await handler(esmEvent([{ value: seed()[1] }]))
    expect(note()).toMatchObject({ coords: [-68.21, 44.31], coordsFrom: 'route' })

    await setPlace(15, 60, { lat: 44.3, lon: -68.2 })
    expect(note()).toMatchObject({ coords: [-68.2, 44.3] })
    expect(note()).not.toHaveProperty('coordsFrom')

    await setPlace(16, 70, null)
    expect(note()).toMatchObject({ coords: [-68.21, 44.31], coordsFrom: 'route' })
  })

  it('a delete leaves the page and the CDN, and a duplicate reuses the same invalidation', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    const removal = revision(11, 'event_delete', eid(3), TRIP)
    await world.revisions.record(removal)
    const batch = esmEvent([{ value: removal }, { value: removal }])
    await handler(batch)
    await handler(batch)

    expect(textsOf(world.dataWrites(TRIP).at(-1))).toEqual(['Maine', 'keep'])
    expect(world.invalidations).toEqual(
      Array(2).fill({ path: `/trips/${TRIP}/assets/${eid(3)}*`, reference: `delete-${eid(3)}` }),
    )
  })

  it('keeps the CDN copy until the page stops naming it', async () => {
    const world = fakeWorld({ store: seed() })
    const removal = revision(12, 'event_delete', eid(3), TRIP)
    await world.revisions.record(removal)
    const order: string[] = []
    const handler = createLivePublisherHandler({
      ...world.deps,
      publish: {
        ...world.deps.publish,
        writer: {
          ...world.deps.publish.writer,
          deleteKeys: async () => {
            order.push('purge')
          },
        },
      },
      invalidate: async () => {
        order.push('invalidate')
      },
    })
    await handler(esmEvent([{ value: removal }]))
    expect(order).toEqual(['purge', 'invalidate'])
  })

  it('does the same for untripped events on the atlas', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: seed()[3] }]))
    world.clock.advanceSec(1)

    const removal = revision(13, 'event_delete', eid(4), null)
    await world.revisions.record(removal)
    await handler(esmEvent([{ value: removal }]))

    expect(world.writer.files.get('atlas/data.json')).toMatchObject({ strays: [] })
    expect(world.invalidations).toEqual([
      { path: `/atlas/assets/${eid(4)}*`, reference: `delete-${eid(4)}` },
    ])
  })

  it('a deleted voice note leaves the page, the bucket and the CDN', async () => {
    const voiceNote = makeEnvelope({
      eventId: eid(5), type: 'audio', tripId: TRIP, text: 'Sound of rain', createdAt: at(40),
      meta: { s3Key: 'assets/rain.m4a', transcript: 'rain on the tent' },
    })
    const world = fakeWorld({ store: [...seed(), voiceNote] })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: voiceNote }]))
    expect(world.writer.files.has(`trips/${TRIP}/assets/${eid(5)}.m4a`)).toBe(true)
    world.clock.advanceSec(1)

    const removal = revision(14, 'event_delete', eid(5), TRIP)
    await world.revisions.record(removal)
    await handler(esmEvent([{ value: removal }]))

    expect(textsOf(world.dataWrites(TRIP).at(-1))).toEqual(['Maine', 'keep', 'gone'])
    expect(world.writer.files.has(`trips/${TRIP}/assets/${eid(5)}.m4a`)).toBe(false)
    expect(world.invalidations).toEqual([
      { path: `/trips/${TRIP}/assets/${eid(5)}*`, reference: `delete-${eid(5)}` },
    ])
  })

  it('a deleted video leaves the page, and its file and poster leave the bucket and the CDN', async () => {
    const video = makeEnvelope({
      eventId: eid(6), type: 'video', tripId: TRIP, text: 'Ferry leaving', createdAt: at(40),
      meta: { s3Key: 'assets/ferry.mp4', mime: 'video/mp4' },
    })
    const world = fakeWorld({ store: [...seed(), video] })
    const handler = createLivePublisherHandler(world.deps)
    const filesOf = () => [...world.writer.files.keys()].filter((key) => key.includes(eid(6))).sort()
    await handler(esmEvent([{ value: video }]))
    expect(filesOf()).toEqual([
      `trips/${TRIP}/assets/${eid(6)}.jpg`,
      `trips/${TRIP}/assets/${eid(6)}.mp4`,
      `trips/${TRIP}/assets/${eid(6)}.thumb.jpg`,
    ])
    world.clock.advanceSec(1)

    const removal = revision(15, 'event_delete', eid(6), TRIP)
    await world.revisions.record(removal)
    await handler(esmEvent([{ value: removal }]))

    expect(textsOf(world.dataWrites(TRIP).at(-1))).toEqual(['Maine', 'keep', 'gone'])
    expect(filesOf()).toEqual([])
    // one wildcard path covers the .mp4 and both JPEGs
    expect(world.invalidations).toEqual([
      { path: `/trips/${TRIP}/assets/${eid(6)}*`, reference: `delete-${eid(6)}` },
    ])
  })

  describe('a deleted question to @bot', () => {
    const asking = (tripId: string | null) => [
      makeEnvelope({ eventId: eid(30), type: 'note', tripId, text: '@bot what is this?', createdAt: at(40) }),
      makeEnvelope({
        eventId: eid(31), type: 'bot_reply', tripId, text: 'A gull.', createdAt: at(41),
        meta: { replyTo: eid(30) },
      }),
    ]

    it('takes its reply off the page with it while the graph still holds both', async () => {
      const [question, reply] = asking(TRIP)
      const world = fakeWorld({ store: [...seed(), question!, reply!] })
      const handler = createLivePublisherHandler(world.deps)
      await handler(esmEvent([{ value: reply }]))
      expect(textsOf(world.dataWrites(TRIP).at(-1))).toEqual(['Maine', 'keep', 'gone', '@bot what is this?', 'A gull.'])
      world.clock.advanceSec(1)

      const removal = revision(32, 'event_delete', eid(30), TRIP)
      await world.revisions.record(removal)
      await handler(esmEvent([{ value: removal }]))
      expect(textsOf(world.dataWrites(TRIP).at(-1))).toEqual(['Maine', 'keep', 'gone'])
    })

    it('writes identical bytes when the delete is delivered again', async () => {
      const [question, reply] = asking(TRIP)
      const world = fakeWorld({ store: [...seed(), question!, reply!] })
      const handler = createLivePublisherHandler(world.deps)
      const removal = revision(34, 'event_delete', eid(30), TRIP)
      await world.revisions.record(removal)
      const batch = esmEvent([{ value: removal }])

      await handler(batch)
      await handler(batch) // a delete bypasses the debounce both times
      const writes = world.dataWrites(TRIP)
      expect(writes).toHaveLength(2)
      expect(textsOf(writes[0])).toEqual(['Maine', 'keep', 'gone'])
      expect(JSON.stringify(writes[1])).toBe(JSON.stringify(writes[0]))
    })

    it('takes an untripped reply off the atlas with it', async () => {
      const [question, reply] = asking(null)
      const world = fakeWorld({ store: [...seed(), question!, reply!] })
      const handler = createLivePublisherHandler(world.deps)
      await handler(esmEvent([{ value: reply }]))
      expect(world.writer.files.get('atlas/data.json')).toMatchObject({
        strays: [{ eventId: eid(4) }, { eventId: eid(30) }, { eventId: eid(31), replyTo: eid(30) }],
      })
      world.clock.advanceSec(1)

      const removal = revision(33, 'event_delete', eid(30), null)
      await world.revisions.record(removal)
      await handler(esmEvent([{ value: removal }]))
      expect(world.writer.files.get('atlas/data.json')).toMatchObject({
        strays: [expect.objectContaining({ eventId: eid(4) })],
      })
    })
  })
})
