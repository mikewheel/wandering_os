import { beforeEach, describe, expect, it } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb'
import type { Envelope } from '@wos/shared'
import { FLUSH_PENDING_EVENT, createLivePublisherHandler } from '../src/live.js'
import { createDdbTripStartedLoader } from '../src/handler.js'
import { at, eid, esmEvent, fakeWorld, makeEnvelope, type FakeWorld } from './helpers.js'

const TRIP = 'test-live-held-1'

const start = makeEnvelope({
  eventId: eid(1), type: 'trip_start', tripId: TRIP, text: 'Held · Jul 2026', createdAt: at(0),
  meta: { publishWhileLive: false },
})
const fix = makeEnvelope({
  eventId: eid(2), type: 'location_stream', tripId: TRIP, createdAt: at(60),
  meta: { lat: 37.7833, lon: -122.4021 },
})
const note = makeEnvelope({ eventId: eid(3), type: 'note', tripId: TRIP, text: 'held back', createdAt: at(90) })
const photo = makeEnvelope({
  eventId: eid(4), type: 'photo', tripId: TRIP, createdAt: at(100),
  meta: { s3Key: `assets/${eid(4)}/attachment.jpg`, lat: 37.784, lon: -122.401 },
})
const end = makeEnvelope({ eventId: eid(5), type: 'trip_end', tripId: TRIP, createdAt: at(120) })
const stray = makeEnvelope({ eventId: eid(6), type: 'note', text: 'untripped', createdAt: at(95) })

const batch = (...envelopes: Envelope[]) => esmEvent(envelopes.map((value) => ({ value })))

/**
 * A trip whose trip_start the produce function has stored with the switch
 * off: STATE holds `startedAt` and `publishWhileLive: false` before the event
 * reaches the graph and the bus.
 */
const heldWorld = () => {
  const world = fakeWorld({
    store: [start, fix, note, photo],
    states: { [TRIP]: { startedAt: start.createdAt, publishWhileLive: false } },
  })
  return { world, handler: createLivePublisherHandler(world.deps) }
}

/** trip_end as the produce function stores it: `endedAt` first, then the graph and the bus. */
const endTrip = (world: FakeWorld) => {
  world.states.get(TRIP)!.endedAt = end.createdAt
  world.store.push(end)
}

const tripFiles = (world: FakeWorld, tripId = TRIP) =>
  [...world.writer.files.keys()].filter((key) => key.startsWith(`trips/${tripId}/`))
const indexIds = (world: FakeWorld) =>
  ((world.writer.files.get('trips/index.json') as { trips: { id: string }[] } | undefined)?.trips ?? [])
    .map((t) => t.id)
const atlas = (world: FakeWorld) =>
  world.writer.files.get('atlas/data.json') as
    | { trips: { id: string }[]; strays: { eventId: string }[] }
    | undefined

/**
 * Every consumer ships a duplicate-delivery test before its handler logic
 * (CLAUDE.md / PRD §5.5). A held trip's batches are redelivered like any
 * other, and none of them may publish the trip.
 */
describe('duplicate delivery of a held trip', () => {
  it('a duplicated trip_start batch writes nothing, both times', async () => {
    const { world, handler } = heldWorld()
    await handler(batch(start))
    await handler(batch(start)) // bypasses the debounce both times
    expect(world.writer.puts).toEqual([])
    expect(world.loads.trips).toEqual([])
  })

  it('a duplicated trip_end batch writes identical bytes', async () => {
    const { world, handler } = heldWorld()
    await handler(batch(start))
    endTrip(world)
    await handler(batch(end))
    await handler(batch(end))

    const writes = world.dataWrites(TRIP)
    expect(writes).toHaveLength(2)
    expect(JSON.stringify(writes[1])).toBe(JSON.stringify(writes[0]))
    const lives = world.writer.puts.filter((p) => p.key === `trips/${TRIP}/live.json`)
    expect(JSON.stringify(lives[1]!.body)).toBe(JSON.stringify(lives[0]!.body))
    // the listings change once; the second pass finds nothing to change
    expect(world.writer.puts.filter((p) => p.key === 'trips/index.json')).toHaveLength(1)
    expect(world.writer.puts.filter((p) => p.key === 'atlas/data.json')).toHaveLength(1)
  })
})

describe('a trip held until it ends (PRD §9.3)', () => {
  it('writes nothing to the web while held, trip_start included, and loads nothing', async () => {
    const { world, handler } = heldWorld()
    await handler(batch(start))
    await handler(batch(fix))
    world.clock.advanceSec(60)
    await handler(batch(note, photo))

    expect(world.writer.puts).toEqual([])
    expect(tripFiles(world)).toEqual([])
    expect(world.loads.trips).toEqual([]) // no snapshot, so no photo is encoded
    const takedowns = world.logs.filter((l) => l.msg === 'held — takedown enforced, no page regenerated')
    expect(takedowns).toHaveLength(2)
    expect(takedowns[0]).toMatchObject({ tripId: TRIP, reason: 'held', trigger: 'kafka' })
  })

  it('keeps consuming: the marker debounces a burst, as for a hidden trip', async () => {
    const { world, handler } = heldWorld()
    await handler(batch(start))
    await handler(batch(note))
    expect(await world.markers.get({ tripId: TRIP })).toMatchObject({
      lastPublishedAt: new Date(world.clock.now).toISOString(),
      pendingSince: expect.any(String),
    })
    expect(world.writer.deletes).toHaveLength(1)
  })

  it('a pending held trip is not published by the scheduled pass', async () => {
    const { world, handler } = heldWorld()
    await handler(batch(start))
    await handler(batch(note)) // inside the window: pending
    world.clock.advanceSec(60)
    await handler(FLUSH_PENDING_EVENT)

    expect(world.writer.puts).toEqual([])
    expect(world.loads.trips).toEqual([])
    expect(await world.markers.listPending()).toEqual([])
    expect(world.logs.at(-1)).toMatchObject({ reason: 'held', trigger: 'schedule' })
  })

  it('the trip_end batch publishes every event as archived, with index and atlas entries', async () => {
    const { world, handler } = heldWorld()
    await handler(batch(start))
    await handler(batch(note, photo))
    endTrip(world)
    await handler(batch(end))

    const data = world.dataWrites(TRIP)[0] as {
      trip: { status: string; endedAt: string }
      events: { id: string; asset: unknown }[]
    }
    expect(data.trip).toMatchObject({ status: 'archived', endedAt: end.createdAt })
    expect(data.events.map((e) => e.id)).toEqual([start, note, photo, end].map((e) => e.eventId))
    expect(data.events.find((e) => e.id === photo.eventId)?.asset).not.toBeNull()
    expect(tripFiles(world).sort()).toEqual([`trips/${TRIP}/data.json`, `trips/${TRIP}/live.json`])
    expect(indexIds(world)).toEqual([TRIP])
    expect(atlas(world)?.trips.map((t) => t.id)).toEqual([TRIP])
    expect(JSON.stringify([...world.writer.files.values()])).not.toContain('publishWhileLive')
  })

  it('an untripped stray in a held trip’s batch still reaches the homepage', async () => {
    const { world, handler } = heldWorld()
    world.store.push(stray)
    await handler(batch(start, stray))

    expect(tripFiles(world)).toEqual([])
    expect(atlas(world)?.strays.map((s) => s.eventId)).toEqual([stray.eventId])
    expect(atlas(world)?.trips).toEqual([])
  })

  it('publishes live once the owner releases the hold', async () => {
    const { world, handler } = heldWorld()
    await handler(batch(start))
    world.states.get(TRIP)!.holdReleasedAt = at(110)
    world.clock.advanceSec(60)
    await handler(batch(note))

    const data = world.dataWrites(TRIP)
    expect(data).toHaveLength(1)
    expect(data[0]).toMatchObject({ trip: { status: 'live' } })
    expect(indexIds(world)).toEqual([TRIP])
  })

  it('a trip that is also hidden stays down after trip_end', async () => {
    const { world, handler } = heldWorld()
    world.hidden.add(TRIP)
    endTrip(world)
    await handler(batch(end))

    expect(world.writer.puts).toEqual([])
    expect(world.logs.at(-1)).toMatchObject({
      msg: 'hidden — takedown enforced, no page regenerated',
      reason: 'hidden',
    })
  })
})

/**
 * A replay re-derives the hold from the archive: the graph-writer stores
 * `publishWhileLive` from the replayed trip_start, and `endedAt` from the
 * replayed trip_end, before it forwards either event. Each test edits STATE
 * as the graph-writer would and hands the handler the replayed batches in
 * archive order.
 */
describe('a held trip through a replay', () => {
  const published = async () => {
    const { world, handler } = heldWorld()
    await handler(batch(start))
    endTrip(world)
    await handler(batch(end))
    return { world, handler, page: world.dataWrites(TRIP).at(-1) }
  }

  it('a finished trip keeps its page, because its STATE row still has endedAt', async () => {
    const { world, handler, page } = await published()
    const files = tripFiles(world)
    world.writer.deletes.length = 0
    world.clock.advanceSec(600)

    await handler(batch(start))
    world.clock.advanceSec(60)
    await handler(batch(fix, note, photo))
    world.clock.advanceSec(60)
    await handler(batch(end))

    expect(world.writer.deletes).toEqual([])
    expect(tripFiles(world)).toEqual(files)
    expect(world.dataWrites(TRIP).at(-1)).toEqual(page)
    expect(indexIds(world)).toEqual([TRIP])
  })

  it('into an empty ledger, the page goes with the replayed trip_start and returns with trip_end', async () => {
    const { world, handler, page } = await published()
    world.states.clear()
    world.markers.rows.clear()
    world.clock.advanceSec(600)

    world.states.set(TRIP, { startedAt: start.createdAt, publishWhileLive: false })
    await handler(batch(start))
    await handler(batch(fix, note, photo))
    expect(tripFiles(world)).toEqual([])
    expect(indexIds(world)).toEqual([])
    expect(atlas(world)?.trips).toEqual([])

    world.states.get(TRIP)!.endedAt = end.createdAt
    world.clock.advanceSec(60)
    await handler(batch(end))
    expect(world.dataWrites(TRIP).at(-1)).toEqual(page)
    expect(indexIds(world)).toEqual([TRIP])
    expect(atlas(world)?.trips.map((t) => t.id)).toEqual([TRIP])
  })
})

describe('no first page before trip_start is stored', () => {
  const OPEN = 'test-live-early-1'
  const openStart = makeEnvelope({ eventId: eid(11), type: 'trip_start', tripId: OPEN, text: 'Early', createdAt: at(0) })
  const earlyNote = makeEnvelope({ eventId: eid(12), type: 'note', tripId: OPEN, text: 'first', createdAt: at(30) })

  it('skips a note that arrives first: nothing on the web, no marker', async () => {
    const world = fakeWorld({ store: [earlyNote], states: {} })
    const handler = createLivePublisherHandler(world.deps)
    await handler(batch(earlyNote))
    await handler(batch(earlyNote)) // redelivered: still waiting

    expect(world.writer.puts).toEqual([])
    expect(world.loads.trips).toEqual([])
    expect(await world.markers.get({ tripId: OPEN })).toBeUndefined()
    expect(world.logs.filter((l) => l.msg === 'waiting for trip_start')).toEqual([
      expect.objectContaining({ tripId: OPEN }),
      expect.objectContaining({ tripId: OPEN }),
    ])
  })

  it('the later trip_start batch publishes both events', async () => {
    const world = fakeWorld({ store: [earlyNote], states: {} })
    const handler = createLivePublisherHandler(world.deps)
    await handler(batch(earlyNote))
    world.states.set(OPEN, { startedAt: openStart.createdAt })
    world.store.unshift(openStart)
    await handler(batch(openStart))

    const data = world.dataWrites(OPEN) as { events: { id: string }[] }[]
    expect(data).toHaveLength(1)
    expect(data[0]!.events.map((e) => e.id)).toEqual([openStart.eventId, earlyNote.eventId])
  })

  it('a held trip_start that arrives after a note holds both until trip_end', async () => {
    const early = makeEnvelope({ eventId: eid(7), type: 'note', tripId: TRIP, text: 'early', createdAt: at(30) })
    const world = fakeWorld({ store: [early], states: {} })
    const handler = createLivePublisherHandler(world.deps)
    await handler(batch(early))
    world.states.set(TRIP, { startedAt: start.createdAt, publishWhileLive: false })
    world.store.unshift(start)
    await handler(batch(start))
    expect(world.writer.puts).toEqual([])

    endTrip(world)
    await handler(batch(end))
    const data = world.dataWrites(TRIP) as { events: { id: string }[] }[]
    expect(data[0]!.events.map((e) => e.id)).toEqual([start.eventId, early.eventId, end.eventId])
  })

  it('a batch of fixes for a trip without trip_start waits instead of failing', async () => {
    const lone = makeEnvelope({
      eventId: eid(13), type: 'location_stream', tripId: OPEN, createdAt: at(10),
      meta: { lat: 37.7833, lon: -122.4021 },
    })
    const world = fakeWorld({ store: [lone], states: {} })
    await expect(createLivePublisherHandler(world.deps)(batch(lone))).resolves.toBeUndefined()
    expect(world.writer.puts).toEqual([])
  })

  it('reads the ledger only before a trip’s first page, and not for a batch with trip_start', async () => {
    const world = fakeWorld({ store: [openStart, earlyNote], states: { [OPEN]: { startedAt: openStart.createdAt } } })
    let reads = 0
    const tripStarted = world.deps.tripStarted!
    world.deps.tripStarted = async (tripId) => {
      reads += 1
      return tripStarted(tripId)
    }
    const handler = createLivePublisherHandler(world.deps)
    await handler(batch(openStart))
    world.clock.advanceSec(60)
    await handler(batch(earlyNote))

    expect(world.dataWrites(OPEN)).toHaveLength(2)
    expect(reads).toBe(0)
  })
})

describe('the tripStarted loader (DynamoDB)', () => {
  const ddbMock = mockClient(DynamoDBDocumentClient)
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))
  beforeEach(() => ddbMock.reset())

  it.each([
    ['a STATE row with startedAt', true, { Item: { startedAt: at(0) } }],
    ['a STATE row without startedAt', false, { Item: { lastEventId: eid(1) } }],
    ['no STATE row', false, {}],
  ])('%s → started: %s', async (_, started, output) => {
    ddbMock.on(GetCommand).resolves(output)
    await expect(createDdbTripStartedLoader(ddb, 'ledger')(TRIP)).resolves.toBe(started)
  })

  it('reads startedAt consistently from the trip’s STATE row', async () => {
    ddbMock.on(GetCommand).resolves({})
    await createDdbTripStartedLoader(ddb, 'ledger')(TRIP)
    expect(ddbMock.commandCalls(GetCommand)[0]!.args[0].input).toEqual({
      TableName: 'ledger',
      Key: { pk: `TRIP#${TRIP}`, sk: 'STATE' },
      ConsistentRead: true,
      ProjectionExpression: 'startedAt',
    })
  })

  it('a missing table counts as started, as in the visibility loader', async () => {
    ddbMock.on(GetCommand).rejects(Object.assign(new Error('not found'), { name: 'ResourceNotFoundException' }))
    await expect(createDdbTripStartedLoader(ddb, 'ledger')(TRIP)).resolves.toBe(true)
  })

  it('any other read failure throws, so the batch is retried', async () => {
    ddbMock.on(GetCommand).rejects(new Error('throttled'))
    await expect(createDdbTripStartedLoader(ddb, 'ledger')(TRIP)).rejects.toThrow('throttled')
  })
})
