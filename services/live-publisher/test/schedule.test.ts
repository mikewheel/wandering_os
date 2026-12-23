import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'
import { atlasSchema, ATLAS_KEY, dataJsonSchema, liveJsonSchema } from '@wos/publisher'
import { handler as lambdaHandler } from '../src/handler.js'
import { FLUSH_PENDING_EVENT, createLivePublisherHandler } from '../src/live.js'
import { ATLAS_MARKER, createDdbMarkerStore, type MarkerKey } from '../src/markers.js'
import { at, eid, esmEvent, fakeWorld, makeEnvelope, type FakeWorld } from './helpers.js'

const TRIP = 'test-live-tick-1'
const OTHER = 'test-live-tick-2'

/** A trip with a start and one note. `base` keeps the event ids of two trips apart. */
const seed = (tripId = TRIP, base = 0) => [
  makeEnvelope({ eventId: eid(base + 1), type: 'trip_start', tripId, text: 'Tick', createdAt: at(0) }),
  makeEnvelope({ eventId: eid(base + 2), type: 'note', tripId, text: 'first', createdAt: at(30) }),
]

const note = (n: number, tripId = TRIP) =>
  makeEnvelope({ eventId: eid(n), type: 'note', tripId, text: `note ${n}`, createdAt: at(n * 30) })

const strayNote = (n: number) =>
  makeEnvelope({
    eventId: eid(100 + n),
    type: 'note',
    tripId: null,
    text: `stray ${n}`,
    createdAt: at(n * 30),
    meta: { lat: 37.7833, lon: -122.4021 },
  })

type Handler = ReturnType<typeof createLivePublisherHandler>

/**
 * Rebuilds the trip, then delivers one more note ten seconds later. The
 * debounce skips that batch: the note is in the graph and missing from the page.
 */
async function skipOneNote(world: FakeWorld, handler: Handler, tripId = TRIP, n = 3): Promise<void> {
  const first = world.store.find((e) => e.tripId === tripId && e.type === 'note')!
  await handler(esmEvent([{ value: first }]))
  world.clock.advanceSec(10)
  const late = note(n, tripId)
  world.store.push(late)
  await handler(esmEvent([{ value: late }]))
}

const eventIds = (world: FakeWorld, tripId = TRIP): string[] =>
  dataJsonSchema.parse(world.writer.files.get(`trips/${tripId}/data.json`)).events.map((e) => e.id)

const strayIds = (world: FakeWorld): string[] =>
  atlasSchema.parse(world.writer.files.get(ATLAS_KEY)).strays.map((stray) => stray.eventId)

const nowIso = (world: FakeWorld, plusSec = 0): string =>
  new Date(world.clock.now + plusSec * 1000).toISOString()

/**
 * Every consumer ships a duplicate-delivery test before its handler logic
 * (PRD §5.5). EventBridge delivers a scheduled event at least once, and a
 * slow tick is still running when the next one starts.
 */
describe('a tick delivered twice', () => {
  it('rebuilds a pending trip once', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    await skipOneNote(world, handler)
    world.clock.advanceSec(50)

    await handler(FLUSH_PENDING_EVENT)
    await handler(FLUSH_PENDING_EVENT)

    expect(world.loads.trips).toHaveLength(2) // the first rebuild, and one for the two ticks
    expect(world.dataWrites(TRIP)).toHaveLength(2)
    expect(eventIds(world)).toContain(eid(3))
  })

  it('leaves a trip to the tick that is still rebuilding it a minute later', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    await skipOneNote(world, handler)
    world.clock.advanceSec(50)

    // Lambda gives a tick five minutes. The first one is still loading the
    // trip when the schedule starts the next.
    const context = { getRemainingTimeInMillis: () => 300_000 }
    world.duringNextLoad(async () => {
      world.clock.advanceSec(60)
      await handler(FLUSH_PENDING_EVENT, context)
    })
    await handler(FLUSH_PENDING_EVENT, context)

    expect(world.loads.trips).toHaveLength(2)
    expect(world.dataWrites(TRIP)).toHaveLength(2)
    expect((await world.markers.get({ tripId: TRIP }))?.pendingSince).toBeUndefined()
  })

  it('skips a trip that another tick claimed between its read and its claim, and goes on', async () => {
    const world = fakeWorld({ store: [...seed(), ...seed(OTHER, 10)] })
    const handler = createLivePublisherHandler(world.deps)
    await skipOneNote(world, handler)
    await skipOneNote(world, handler, OTHER, 13)
    world.clock.advanceSec(50)

    const read = world.markers.get
    world.markers.get = async (key) => {
      world.markers.get = read
      const marker = await read(key)
      await world.markers.claimFlush(key, nowIso(world, 120), marker?.rev ?? 0)
      return marker
    }
    await handler(FLUSH_PENDING_EVENT)

    expect(world.loads.trips).toEqual([TRIP, OTHER, OTHER])
    expect((await world.markers.get({ tripId: TRIP }))?.retryAt).toBe(nowIso(world, 120))
    expect(eventIds(world, OTHER)).toContain(eid(13))
  })

  it('skips a listed row that is gone, or is no longer pending', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: seed()[1]! }])) // published, nothing pending
    world.clock.advanceSec(50)

    // the index trails the table: it can still list a row whose mark is cleared
    world.markers.listPending = async () => [{ tripId: 'test-live-tick-gone' }, { tripId: TRIP }]
    await handler(FLUSH_PENDING_EVENT)

    expect(world.loads.trips).toHaveLength(1)
    expect(world.markers.rows.has('TRIP#test-live-tick-gone')).toBe(false)
  })
})

describe('a debounced change reaches the page on a tick', () => {
  it('a debounced trip event is on the page after a tick, with no further Kafka record', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    await skipOneNote(world, handler)
    expect(eventIds(world)).not.toContain(eid(3))

    world.clock.advanceSec(50)
    await handler(FLUSH_PENDING_EVENT)

    expect(eventIds(world)).toContain(eid(3))
    expect(await world.markers.get({ tripId: TRIP })).toEqual({
      lastPublishedAt: nowIso(world),
      headEventId: eid(3),
      rev: 4, // the first rebuild, the skip, the claim and the tick's rebuild
    })
    expect(await world.markers.listPending()).toEqual([])
    expect(world.logs.filter((line) => line.msg === 'regenerated')).toEqual([
      expect.objectContaining({ tripId: TRIP, trigger: 'kafka', headEventId: eid(2) }),
      expect.objectContaining({ tripId: TRIP, trigger: 'schedule', headEventId: eid(3) }),
    ])
  })

  it('a tick inside the window writes nothing and leaves the trip pending; a tick after it rebuilds', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    await skipOneNote(world, handler)
    const writes = world.writer.puts.length
    const marker = await world.markers.get({ tripId: TRIP })

    world.clock.advanceSec(30) // 40 s after the rebuild
    await handler(FLUSH_PENDING_EVENT)
    expect(world.writer.puts).toHaveLength(writes)
    expect(world.loads.trips).toHaveLength(1)
    expect(await world.markers.get({ tripId: TRIP })).toEqual(marker)

    world.clock.advanceSec(5) // 45 s: the window has passed
    await handler(FLUSH_PENDING_EVENT)
    expect(eventIds(world)).toContain(eid(3))
    expect((await world.markers.get({ tripId: TRIP }))?.pendingSince).toBeUndefined()
  })

  it('a tick with nothing pending loads no trip and writes nothing', async () => {
    const world = fakeWorld({ store: [...seed(), strayNote(1)] })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: seed()[1]! }, { value: strayNote(1) }]))
    const before = {
      writes: world.writer.puts.length,
      loads: structuredClone(world.loads),
      rows: structuredClone([...world.markers.rows]),
      logs: world.logs.length,
    }

    world.clock.advanceSec(120)
    await handler(FLUSH_PENDING_EVENT)

    expect({
      writes: world.writer.puts.length,
      loads: world.loads,
      rows: [...world.markers.rows],
      logs: world.logs.length,
    }).toEqual(before)
  })

  it('a pending stray is on the homepage after a tick', async () => {
    const world = fakeWorld({ store: [strayNote(1)] })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: strayNote(1) }]))
    world.clock.advanceSec(10)
    world.store.push(strayNote(2))
    await handler(esmEvent([{ value: strayNote(2) }])) // deferred
    expect(strayIds(world)).toEqual([eid(101)])

    world.clock.advanceSec(50)
    await handler(FLUSH_PENDING_EVENT)

    expect(strayIds(world)).toEqual([eid(101), eid(102)])
    expect(await world.markers.get(ATLAS_MARKER)).toEqual({ lastPublishedAt: nowIso(world), rev: 4 })
    // the publisher core logs the same message; the handler's line names the trigger
    const rebuilt = world.logs.filter((line) => line.msg === 'atlas strays regenerated' && line.trigger)
    expect(rebuilt).toEqual([
      expect.objectContaining({ trigger: 'kafka', strays: 1 }),
      expect.objectContaining({ trigger: 'schedule', strays: 2 }),
    ])
  })

  it('rebuilds every page that is due in one tick', async () => {
    const world = fakeWorld({ store: [...seed(), ...seed(OTHER, 10), strayNote(1)] })
    const handler = createLivePublisherHandler(world.deps)
    await skipOneNote(world, handler)
    await skipOneNote(world, handler, OTHER, 13)
    await handler(esmEvent([{ value: strayNote(1) }]))
    world.clock.advanceSec(10)
    world.store.push(strayNote(2))
    await handler(esmEvent([{ value: strayNote(2) }]))
    expect(await world.markers.listPending()).toEqual([
      ATLAS_MARKER,
      { tripId: TRIP },
      { tripId: OTHER },
    ])

    world.clock.advanceSec(50)
    await handler(FLUSH_PENDING_EVENT)

    expect(eventIds(world)).toContain(eid(3))
    expect(eventIds(world, OTHER)).toContain(eid(13))
    expect(strayIds(world)).toEqual([eid(101), eid(102)])
    expect(await world.markers.listPending()).toEqual([])
  })

  it('rebuilds a page whose pendingSince is not a time, and the pages listed after it', async () => {
    const world = fakeWorld({ store: [...seed(), ...seed(OTHER, 10)] })
    const handler = createLivePublisherHandler(world.deps)
    await skipOneNote(world, handler)
    await skipOneNote(world, handler, OTHER, 13)
    world.markers.rows.get(`TRIP#${TRIP}`)!.pendingSince = 'yesterday' // edited by hand
    expect(await world.markers.listPending()).toEqual([{ tripId: TRIP }, { tripId: OTHER }])

    world.clock.advanceSec(50)
    await handler(FLUSH_PENDING_EVENT)

    expect(eventIds(world)).toContain(eid(3))
    expect(eventIds(world, OTHER)).toContain(eid(13))
    expect(await world.markers.listPending()).toEqual([])
  })

  it('a hidden trip that is pending produces no web writes on a tick, and its mark clears', async () => {
    const world = fakeWorld({ store: seed(), hidden: [TRIP] })
    const handler = createLivePublisherHandler(world.deps)
    await skipOneNote(world, handler)
    expect(await world.markers.listPending()).toEqual([{ tripId: TRIP }])

    world.clock.advanceSec(50)
    await handler(FLUSH_PENDING_EVENT)

    expect(world.writer.puts).toHaveLength(0)
    expect(world.writer.deletes).toHaveLength(2) // the takedown sweep ran once more
    expect(await world.markers.get({ tripId: TRIP })).toEqual({ lastPublishedAt: nowIso(world), rev: 4 })
    expect(world.logs).toContainEqual(
      expect.objectContaining({
        msg: 'hidden — takedown enforced, no page regenerated',
        tripId: TRIP,
        trigger: 'schedule',
      }),
    )
  })

  it('a trip whose marker has endedAt stays archived when a tick rebuilds it', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    // The graph of this test never shows the trip as ended, so the page is
    // archived only if the rebuild takes the trip end from the marker.
    const end = makeEnvelope({ eventId: eid(9), type: 'trip_end', tripId: TRIP, createdAt: at(200) })
    await handler(esmEvent([{ value: end }]))
    world.clock.advanceSec(10)
    world.store.push(note(3)) // a photo or note that waited for a connection
    await handler(esmEvent([{ value: note(3) }]))

    world.clock.advanceSec(50)
    await handler(FLUSH_PENDING_EVENT)

    expect(eventIds(world)).toContain(eid(3))
    const data = dataJsonSchema.parse(world.writer.files.get(`trips/${TRIP}/data.json`))
    expect(data.trip).toMatchObject({ status: 'archived', endedAt: at(200) })
    expect(liveJsonSchema.parse(world.writer.files.get(`trips/${TRIP}/live.json`)).status).toBe('archived')
    expect((await world.markers.get({ tripId: TRIP }))?.endedAt).toBe(at(200))
  })

  it('statistics that arrived with a skipped batch are on the page after a tick', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: seed()[1]! }]))
    world.clock.advanceSec(10)
    const stats = { schema: 'live_stats.v1', tripId: TRIP, windowEnd: at(60), km: 3.2 }
    await handler(esmEvent([{ value: stats }]))

    world.clock.advanceSec(50)
    await handler(FLUSH_PENDING_EVENT)

    expect(liveJsonSchema.parse(world.writer.files.get(`trips/${TRIP}/live.json`)).stats.km).toBe(3.2)
    expect((await world.markers.get({ tripId: TRIP }))?.stats).toMatchObject({ km: 3.2 })
  })
})

describe('a tick and a batch that rebuild one page at the same time', () => {
  it('a batch that publishes while a tick is rebuilding leaves the trip pending, and the next tick puts the newest event on the page', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    await skipOneNote(world, handler)
    world.clock.advanceSec(50)

    world.duringNextLoad(async () => {
      // The tick has its snapshot. A fourth note is stored, and its batch
      // rebuilds the page and writes the marker before the tick continues.
      world.store.push(note(4))
      await handler(esmEvent([{ value: note(4) }]))
    })
    await handler(FLUSH_PENDING_EVENT)

    // the tick wrote last, from the older snapshot
    expect(eventIds(world)).not.toContain(eid(4))
    expect((await world.markers.get({ tripId: TRIP }))?.pendingSince).toBe(nowIso(world))
    expect(world.logs).toContainEqual(
      expect.objectContaining({ msg: 'rebuild left pending', tripId: TRIP, trigger: 'schedule' }),
    )

    world.clock.advanceSec(60)
    await handler(FLUSH_PENDING_EVENT)
    expect(eventIds(world)).toContain(eid(4))
    expect((await world.markers.get({ tripId: TRIP }))?.pendingSince).toBeUndefined()
  })

  it('a tick that publishes while a batch is rebuilding leaves the trip pending, with the trip end and statistics of the batch', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    await skipOneNote(world, handler)
    world.clock.advanceSec(50)

    const end = makeEnvelope({ eventId: eid(9), type: 'trip_end', tripId: TRIP, createdAt: at(200) })
    const stats = { schema: 'live_stats.v1', tripId: TRIP, windowEnd: at(180), km: 3.2 }
    world.duringNextLoad(async () => {
      // the batch has its snapshot; a tick rebuilds the pending trip first
      await handler(FLUSH_PENDING_EVENT)
    })
    await handler(esmEvent([{ value: end }, { value: stats }]))

    expect(world.loads.trips).toHaveLength(3) // the first rebuild, the batch and the tick
    expect(await world.markers.get({ tripId: TRIP })).toMatchObject({
      pendingSince: nowIso(world),
      endedAt: at(200),
      stats: { windowEnd: at(180), km: 3.2 },
    })
    expect(world.logs).toContainEqual(
      expect.objectContaining({ msg: 'rebuild left pending', tripId: TRIP, trigger: 'kafka' }),
    )

    world.clock.advanceSec(60)
    await handler(FLUSH_PENDING_EVENT)
    const live = liveJsonSchema.parse(world.writer.files.get(`trips/${TRIP}/live.json`))
    expect(live.status).toBe('archived')
    expect(live.stats.km).toBe(3.2)
    expect(await world.markers.get({ tripId: TRIP })).toMatchObject({ endedAt: at(200) })
    expect(await world.markers.listPending()).toEqual([])
  })

  /**
   * Runs `batch` and a tick so that each defeats the other's marker write: the
   * tick claims the page while the batch is loading it, and is still loading
   * it when the batch ends.
   */
  async function defeatBothWrites(
    world: FakeWorld,
    handler: Handler,
    batch: unknown,
    page: MarkerKey,
  ): Promise<void> {
    const gate = (): { opened: Promise<void>; open: () => void } => {
      let open!: () => void
      const opened = new Promise<void>((resolve) => {
        open = resolve
      })
      return { opened, open }
    }
    const tickLoads = gate()
    const batchEnds = gate()
    // Lambda gives every invocation five minutes, and a tick's claim lasts as long
    const context = { getRemainingTimeInMillis: () => 300_000 }
    let tick!: Promise<void>
    world.duringNextLoad(async () => {
      world.duringNextLoad(async () => {
        tickLoads.open()
        await batchEnds.opened
      })
      tick = handler(FLUSH_PENDING_EVENT, context)
      await tickLoads.opened
    })
    await handler(batch, context)
    // the batch lost its write to the claim, which stays while the tick rebuilds
    expect((await world.markers.get(page))?.retryAt).toBe(nowIso(world, 300))
    batchEnds.open()
    await tick
  }

  it('a tick that loses its marker write gives up its claim, and the next tick rebuilds the trip', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    await skipOneNote(world, handler)
    const skippedAt = nowIso(world)
    world.clock.advanceSec(50)

    const fourth = note(4)
    world.store.push(fourth)
    await defeatBothWrites(world, handler, esmEvent([{ value: fourth }]), { tripId: TRIP })

    const lost = world.logs.filter((line) => line.msg === 'rebuild left pending')
    expect(lost.map((line) => line.trigger)).toEqual(['kafka', 'schedule'])
    const marker = await world.markers.get({ tripId: TRIP })
    expect(marker?.pendingSince).toBe(skippedAt)
    expect(marker?.retryAt).toBeUndefined()

    world.clock.advanceSec(60)
    await handler(FLUSH_PENDING_EVENT)
    expect(world.loads.trips).toHaveLength(4) // the first rebuild, the batch and the two ticks
    expect(await world.markers.listPending()).toEqual([])
  })

  it('a tick that loses its marker write for the homepage gives up its claim too', async () => {
    const world = fakeWorld({ store: [strayNote(1)] })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: strayNote(1) }]))
    world.clock.advanceSec(10)
    world.store.push(strayNote(2))
    await handler(esmEvent([{ value: strayNote(2) }])) // deferred
    world.clock.advanceSec(50)

    const third = strayNote(3)
    world.store.push(third)
    await defeatBothWrites(world, handler, esmEvent([{ value: third }]), ATLAS_MARKER)

    expect(world.logs.filter((line) => line.msg === 'rebuild left pending')).toEqual([
      expect.objectContaining({ page: 'atlas', trigger: 'kafka' }),
      expect.objectContaining({ page: 'atlas', trigger: 'schedule' }),
    ])
    expect((await world.markers.get(ATLAS_MARKER))?.retryAt).toBeUndefined()

    world.clock.advanceSec(60)
    await handler(FLUSH_PENDING_EVENT)
    expect(world.loads.strays).toBe(4) // the first rebuild, the batch and the two ticks
    expect(strayIds(world)).toEqual([eid(101), eid(102), eid(103)])
    expect(await world.markers.listPending()).toEqual([])
  })
})

describe('a rebuild that fails on a tick', () => {
  it('keeps the mark and sets retryAt; a tick before retryAt loads nothing; a tick after it rebuilds', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    await skipOneNote(world, handler)
    const skippedAt = nowIso(world)
    world.broken.trips.add(TRIP)

    world.clock.advanceSec(50)
    await handler(FLUSH_PENDING_EVENT) // the tick itself succeeds
    const retryAt = nowIso(world, 60)
    expect(await world.markers.get({ tripId: TRIP })).toMatchObject({ pendingSince: skippedAt, retryAt })
    expect(world.loads.trips).toHaveLength(2)
    expect(world.logs).toContainEqual(
      expect.objectContaining({
        level: 'error',
        msg: 'flush failed',
        tripId: TRIP,
        retryAt,
        err: `Error: no source could load ${TRIP}`,
      }),
    )

    world.broken.trips.delete(TRIP)
    world.clock.advanceSec(59)
    await handler(FLUSH_PENDING_EVENT)
    expect(world.loads.trips).toHaveLength(2)

    world.clock.advanceSec(1)
    await handler(FLUSH_PENDING_EVENT)
    expect(world.loads.trips).toHaveLength(3)
    expect(eventIds(world)).toContain(eid(3))
    expect(await world.markers.get({ tripId: TRIP })).toEqual({
      lastPublishedAt: nowIso(world),
      headEventId: eid(3),
      rev: 5,
    })
  })

  it('waits twice as long after each failure, up to six hours', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    await skipOneNote(world, handler)
    world.broken.trips.add(TRIP)
    world.clock.advanceSec(50)

    const waitsSec: number[] = []
    for (let attempt = 0; attempt < 11; attempt += 1) {
      await handler(FLUSH_PENDING_EVENT)
      const retryAt = Date.parse((await world.markers.get({ tripId: TRIP }))!.retryAt!)
      waitsSec.push((retryAt - world.clock.now) / 1000)
      world.clock.now = retryAt
    }

    expect(world.loads.trips).toHaveLength(12)
    expect(waitsSec).toEqual([60, 110, 220, 440, 880, 1760, 3520, 7040, 14080, 21600, 21600])
  })

  it('claims the trip for at least as long as the invocation can still run', async () => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    await skipOneNote(world, handler)
    world.broken.trips.add(TRIP)
    world.clock.advanceSec(50)

    await handler(FLUSH_PENDING_EVENT, { getRemainingTimeInMillis: () => 115_000 })
    expect((await world.markers.get({ tripId: TRIP }))?.retryAt).toBe(nowIso(world, 115))

    // ten minutes on, the backoff is the longer of the two
    world.clock.advanceSec(600)
    await handler(FLUSH_PENDING_EVENT, { getRemainingTimeInMillis: () => 115_000 })
    expect((await world.markers.get({ tripId: TRIP }))?.retryAt).toBe(nowIso(world, 650))
  })

  it('goes on to the next page', async () => {
    const world = fakeWorld({ store: [...seed(), ...seed(OTHER, 10)] })
    const handler = createLivePublisherHandler(world.deps)
    await skipOneNote(world, handler)
    await skipOneNote(world, handler, OTHER, 13)
    world.broken.trips.add(TRIP)

    world.clock.advanceSec(50)
    await handler(FLUSH_PENDING_EVENT)

    expect(eventIds(world, OTHER)).toContain(eid(13))
    expect(await world.markers.listPending()).toEqual([{ tripId: TRIP }])
    expect(world.logs.filter((line) => line.msg === 'flush failed')).toHaveLength(1)
  })

  it('backs off a failed homepage rebuild the same way', async () => {
    const world = fakeWorld({ store: [strayNote(1)] })
    const handler = createLivePublisherHandler(world.deps)
    await handler(esmEvent([{ value: strayNote(1) }]))
    world.clock.advanceSec(10)
    world.store.push(strayNote(2))
    await handler(esmEvent([{ value: strayNote(2) }]))
    world.broken.strays = true

    world.clock.advanceSec(50)
    await handler(FLUSH_PENDING_EVENT)
    const retryAt = nowIso(world, 60)
    expect((await world.markers.get(ATLAS_MARKER))?.retryAt).toBe(retryAt)
    expect(world.logs).toContainEqual(
      expect.objectContaining({ level: 'error', msg: 'flush failed', page: 'atlas', retryAt }),
    )

    world.broken.strays = false
    world.clock.advanceSec(60)
    await handler(FLUSH_PENDING_EVENT)
    expect(strayIds(world)).toEqual([eid(101), eid(102)])
    expect(await world.markers.listPending()).toEqual([])
  })
})

describe('an event that is neither a Kafka batch nor a tick', () => {
  it('a tick is the constant input of the schedule in infra/lib/web-stack.ts', () => {
    expect(JSON.stringify(FLUSH_PENDING_EVENT)).toBe('{"wos":"flush-pending"}')
  })

  it.each([
    ['an empty object', {}],
    ['another instruction', { wos: 'flush-everything' }],
    ['an EventBridge envelope', { source: 'aws.events', 'detail-type': 'Scheduled Event', detail: {} }],
    ['records that are a list', { records: [] }],
    ['a string', 'flush-pending'],
    ['null', null],
  ])('throws for %s', async (_name, event) => {
    const world = fakeWorld({ store: seed() })
    const handler = createLivePublisherHandler(world.deps)
    await skipOneNote(world, handler)
    world.clock.advanceSec(50)
    const loads = world.loads.trips.length

    await expect(handler(event)).rejects.toThrow('neither a Kafka batch nor a flush tick')
    expect(world.loads.trips).toHaveLength(loads)
  })

  it('names the keys of the event and leaves its values out', async () => {
    const handler = createLivePublisherHandler(fakeWorld().deps)
    const failure = (event: unknown): Promise<unknown> => handler(event).catch((err: unknown) => err)

    expect(await failure({ source: 'aws.events', detail: { text: 'private' } })).toEqual(
      new Error('neither a Kafka batch nor a flush tick (keys: source, detail)'),
    )
    expect(await failure('flush-pending')).toEqual(
      new Error('neither a Kafka batch nor a flush tick (string)'),
    )
  })
})

describe('what a tick costs in DynamoDB', () => {
  const ddbMock = mockClient(DynamoDBDocumentClient)
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))
  beforeEach(() => ddbMock.reset())
  afterEach(() => vi.unstubAllEnvs())

  /** The handler on the DynamoDB marker store, in a world that records every other call. */
  const onLedger = () => {
    const world = fakeWorld({ startMs: Date.parse('2026-07-02T16:00:40.000Z') })
    const handler = createLivePublisherHandler({
      ...world.deps,
      markers: createDdbMarkerStore(ddb, 'ledger'),
    })
    return { world, handler }
  }
  const untouched = (world: FakeWorld): void => {
    expect(world.loads).toEqual({ trips: [], strays: 0 })
    expect(world.writer.puts).toHaveLength(0)
    expect(world.writer.deletes).toHaveLength(0)
    expect(world.invalidations).toHaveLength(0)
  }

  it('with nothing pending: one query on the pending index', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] })
    const { world, handler } = onLedger()
    await handler(FLUSH_PENDING_EVENT)

    expect(ddbMock.calls()).toHaveLength(1)
    expect(ddbMock.commandCalls(QueryCommand)[0]!.args[0].input).toMatchObject({
      TableName: 'ledger',
      IndexName: 'gsi1',
      ExpressionAttributeValues: { ':pending': 'PUBLISH#PENDING' },
    })
    untouched(world)
  })

  it('with a page that is pending and not yet due: one more read, and no write', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [{ pk: 'TRIP#t1' }] })
    ddbMock.on(GetCommand).resolves({
      Item: {
        pk: 'TRIP#t1',
        sk: 'PUBLISH',
        lastPublishedAt: '2026-07-02T16:00:00.000Z',
        pendingSince: '2026-07-02T16:00:10.000Z',
        rev: 2,
      },
    })
    const { world, handler } = onLedger()
    await handler(FLUSH_PENDING_EVENT)

    expect(ddbMock.calls()).toHaveLength(2)
    expect(ddbMock.commandCalls(GetCommand)[0]!.args[0].input).toMatchObject({
      Key: { pk: 'TRIP#t1', sk: 'PUBLISH' },
      ConsistentRead: true,
    })
    untouched(world)
  })

  it('the Lambda entry point runs a tick with the time the invocation has left', async () => {
    for (const name of ['WEB_BUCKET', 'ASSETS_BUCKET', 'ZONES_TABLE', 'LEDGER_TABLE', 'ARCHIVE_BUCKET']) {
      vi.stubEnv(`WOS_${name}`, name.toLowerCase())
    }
    vi.stubEnv('WOS_DISTRIBUTION_ID', 'E123')
    ddbMock.on(QueryCommand).resolves({ Items: [{ pk: 'ATLAS' }] })
    ddbMock.on(GetCommand).resolves({
      Item: { pk: 'ATLAS', sk: 'PUBLISH', pendingSince: '2026-07-02T16:00:10.000Z', rev: 1 },
    })
    // another tick holds the claim, so this one rebuilds nothing
    ddbMock
      .on(UpdateCommand)
      .rejects(new ConditionalCheckFailedException({ message: 'claimed', $metadata: {} }))

    // Seven hours is longer than the longest backoff, so it shows in the claim.
    const leftMs = 7 * 60 * 60_000
    const before = Date.now()
    await lambdaHandler(FLUSH_PENDING_EVENT, { getRemainingTimeInMillis: () => leftMs })

    const claim = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input
    expect(claim.Key).toEqual({ pk: 'ATLAS', sk: 'PUBLISH' })
    const retryAt = Date.parse(claim.ExpressionAttributeValues![':retryAt'] as string)
    expect(retryAt).toBeGreaterThanOrEqual(before + leftMs)
    expect(retryAt).toBeLessThanOrEqual(Date.now() + leftMs)
  })
})
