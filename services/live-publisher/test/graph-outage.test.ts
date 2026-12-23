import { describe, expect, it } from 'vitest'
import type { Envelope } from '@wos/shared'
import {
  ATLAS_KEY,
  TRIPS_INDEX_KEY,
  TripNotFoundError,
  atlasSchema,
  buildSnapshotFromEnvelopes,
  createArchiveStraySource,
  createArchiveTripSource,
  createComparingStraySource,
  createComparingTripSource,
  createFallbackStraySource,
  createFallbackTripSource,
  dataJsonSchema,
  liveJsonSchema,
  strayEventsFromEnvelopes,
  tripsIndexSchema,
  type ArchiveReader,
} from '@wos/publisher'
import { FLUSH_PENDING_EVENT, createLivePublisherHandler } from '../src/live.js'
import { ATLAS_MARKER } from '../src/markers.js'
import { at, eid, esmEvent, fakeWorld, makeEnvelope } from './helpers.js'

/**
 * The graph does not answer for a while, so pages are built from the archive.
 * The archive can lack the newest captures, because the archiver stores a
 * batch one event at a time. Such a page is on the site and stays pending
 * until a tick has built it from the graph.
 */

const TRIP = 'test-live-outage-1'

const seed = (): Envelope[] => [
  makeEnvelope({ eventId: eid(1), type: 'trip_start', tripId: TRIP, text: 'Outage', createdAt: at(0) }),
  makeEnvelope({ eventId: eid(2), type: 'note', tripId: TRIP, text: 'first', createdAt: at(30) }),
]
const note = (n: number): Envelope =>
  makeEnvelope({ eventId: eid(n), type: 'note', tripId: TRIP, text: `note ${n}`, createdAt: at(n * 30) })
const strayNote = (n: number): Envelope =>
  makeEnvelope({ eventId: eid(100 + n), type: 'note', tripId: null, text: `stray ${n}`, createdAt: at(n * 30) })
const batchOf = (...events: unknown[]) => esmEvent(events.map((value) => ({ value })))

type Options = Parameters<typeof fakeWorld>[0] & {
  /** events in the store that the archiver has not stored yet */
  unarchived?: Envelope[]
}

/** A world whose graph is silent at first. The graph holds what is in the store, except for `graph.lacks`. */
function outageWorld({ unarchived = [], ...options }: Options = {}) {
  const world = fakeWorld(options)
  const graph = {
    silent: true,
    isNew: false,
    /** ids of the events that the graph-writer gave up, until a replay */
    lacks: new Set<string>(),
  }
  const held = () => world.store.filter((env) => !graph.lacks.has(env.eventId))
  const missing = new Set(unarchived.map((env) => env.eventId))
  /** when the archive was read, one entry for each build from it */
  const archiveReads: number[] = []
  let duringRead: (() => Promise<void>) | undefined

  const keyOf = (env: Envelope) => `events/${env.eventId}/event.json`
  const reader: ArchiveReader = {
    async *listEventKeys() {
      archiveReads.push(world.clock.now)
      const keys = world.store.filter((env) => !missing.has(env.eventId)).map(keyOf)
      const meanwhile = duringRead
      duringRead = undefined
      await meanwhile?.()
      yield* keys
    },
    get: async (key) => JSON.stringify(world.store.find((env) => keyOf(env) === key)),
  }
  const archive = { trips: createArchiveTripSource(reader), strays: createArchiveStraySource(reader) }
  const reachable = () => {
    if (graph.silent) throw new Error('ServiceUnavailable: no answer after 5000 ms')
  }
  const { publish } = world.deps
  const loadRevisions = publish.loadRevisions!
  const graphTrips = {
    load: async (tripId: string) => {
      reachable()
      if (graph.isNew) throw new TripNotFoundError(tripId)
      return buildSnapshotFromEnvelopes(tripId, held())
    },
  }
  const graphStrays = {
    loadStrays: async () => {
      reachable()
      return { strays: strayEventsFromEnvelopes(held()) }
    },
  }
  return {
    ...world,
    graph,
    /** Ids of the events in the store that the archiver has not stored yet. */
    unarchived: missing,
    archiveReads,
    /** Runs `fn` once, inside the next build from the archive, after the list of its events was read. */
    duringNextArchiveRead(fn: () => Promise<void>) {
      duringRead = fn
    },
    handler: createLivePublisherHandler({
      ...world.deps,
      publish: { ...publish, source: createFallbackTripSource(graphTrips, archive.trips) },
      strays: createFallbackStraySource(graphStrays, archive.strays),
      afterOutage: {
        source: createComparingTripSource(graphTrips, archive.trips, loadRevisions),
        strays: createComparingStraySource(graphStrays, archive.strays, loadRevisions),
      },
    }),
    /** The handler of a deployment that has no graph. */
    archiveOnlyHandler: createLivePublisherHandler({
      ...world.deps,
      publish: { ...publish, source: archive.trips },
      strays: archive.strays,
    }),
  }
}
type OutageWorld = ReturnType<typeof outageWorld>

const pageOf = (world: OutageWorld) =>
  dataJsonSchema.parse(world.writer.files.get(`trips/${TRIP}/data.json`))
const shownIds = (world: OutageWorld): string[] => pageOf(world).events.map((event) => event.id)
const strayIds = (world: OutageWorld): string[] =>
  atlasSchema.parse(world.writer.files.get(ATLAS_KEY)).strays.map((stray) => stray.eventId)
const markerOf = (world: OutageWorld) => world.markers.get({ tripId: TRIP })
const nowIso = (world: OutageWorld, plusSec = 0): string =>
  new Date(world.clock.now + plusSec * 1000).toISOString()
/** The context of an invocation that has just begun: the function's timeout is five minutes. */
const LAMBDA = { getRemainingTimeInMillis: () => 300_000 }
/** A promise, and the function that resolves it. */
const gate = () => {
  let open = (): void => {}
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { opened, open }
}
/** `sec` seconds later, a tick. */
const tickAfter = async (world: OutageWorld, sec: number): Promise<void> => {
  world.clock.advanceSec(sec)
  await world.handler(FLUSH_PENDING_EVENT)
}

/** One tick a minute, for this many hours. */
const ticksFor = async (world: OutageWorld, hours: number): Promise<void> => {
  for (let minute = 0; minute < hours * 60; minute += 1) await tickAfter(world, 60)
}

/** Every consumer ships a duplicate-delivery test before its handler logic (PRD §5.5). */
describe('a batch delivered twice while the graph is silent', () => {
  it('leaves one page from the archive, and the ticks build it from the graph once', async () => {
    const late = note(3)
    const world = outageWorld({ store: [...seed(), late], unarchived: [late] })
    await world.handler(batchOf(late))
    const builtAt = nowIso(world)
    world.clock.advanceSec(5)
    await world.handler(batchOf(late)) // inside the debounce window
    expect(world.dataWrites(TRIP)).toHaveLength(1)
    expect((await markerOf(world))?.pendingSince).toBe(builtAt)

    world.graph.silent = false
    await tickAfter(world, 50)
    await world.handler(FLUSH_PENDING_EVENT)
    expect(world.dataWrites(TRIP)).toHaveLength(2)
    expect(shownIds(world)).toEqual([eid(1), eid(2), eid(3)])
    expect(await world.markers.listPending()).toEqual([])
  })

  it('writes the same page twice for a trip_end, which is pending since the first', async () => {
    const end = makeEnvelope({ eventId: eid(9), type: 'trip_end', tripId: TRIP, createdAt: at(300) })
    const world = outageWorld({ store: [...seed(), end], unarchived: [end] })
    await world.handler(batchOf(end))
    const builtAt = nowIso(world)
    world.clock.advanceSec(5)
    await world.handler(batchOf(end))

    const [first, second] = world.dataWrites(TRIP)
    expect(JSON.stringify(second)).toBe(JSON.stringify(first))
    expect(await markerOf(world)).toMatchObject({ pendingSince: builtAt, endedAt: at(300) })

    world.graph.silent = false
    await tickAfter(world, 50)
    expect(shownIds(world)).toEqual([eid(1), eid(2), eid(9)])
    expect(await world.markers.listPending()).toEqual([])
  })
})

describe('a page built from the archive while the graph is silent', () => {
  it('is on the site and pending, and the tick after the debounce window builds it from the graph', async () => {
    const late = note(3)
    const world = outageWorld({ store: [...seed(), late], unarchived: [late] })
    await world.handler(batchOf(late))
    expect(shownIds(world)).toEqual([eid(1), eid(2)])
    expect(await markerOf(world)).toEqual({
      lastPublishedAt: nowIso(world),
      headEventId: eid(2),
      pendingSince: nowIso(world),
      fromArchive: true,
      rev: 1,
    })
    expect(await world.markers.listPending()).toEqual([{ tripId: TRIP }])

    world.graph.silent = false
    await tickAfter(world, 44) // inside the window
    expect(world.dataWrites(TRIP)).toHaveLength(1)

    await tickAfter(world, 1)
    expect(shownIds(world)).toEqual([eid(1), eid(2), eid(3)])
    expect(await markerOf(world)).toEqual({ lastPublishedAt: nowIso(world), headEventId: eid(3), rev: 3 })
    expect(await world.markers.listPending()).toEqual([])
    expect(world.archiveReads).toHaveLength(2) // the tick compared the two
  })

  it('is archived in both builds after trip_end, and has the last captures and statistics after the second', async () => {
    const late = [note(3), note(4)]
    const end = makeEnvelope({ eventId: eid(9), type: 'trip_end', tripId: TRIP, createdAt: at(300) })
    const stats = { schema: 'live_stats.v1', tripId: TRIP, windowEnd: at(240), km: 3.2 }
    const world = outageWorld({ store: [...seed(), ...late, end], unarchived: [...late, end] })
    await world.handler(batchOf(...late, end, stats))

    expect(pageOf(world).trip).toMatchObject({ status: 'archived', endedAt: at(300) })
    expect(shownIds(world)).toEqual([eid(1), eid(2)])
    expect(await markerOf(world)).toEqual({
      lastPublishedAt: nowIso(world),
      headEventId: eid(2),
      endedAt: at(300),
      stats: expect.objectContaining({ km: 3.2 }) as unknown,
      pendingSince: nowIso(world),
      fromArchive: true,
      rev: 1,
    })

    world.graph.silent = false
    await tickAfter(world, 60)
    expect(pageOf(world).trip).toMatchObject({ status: 'archived', endedAt: at(300) })
    expect(shownIds(world)).toEqual([eid(1), eid(2), eid(3), eid(4), eid(9)])
    expect(liveJsonSchema.parse(world.writer.files.get(`trips/${TRIP}/live.json`)).stats.km).toBe(3.2)
    expect(await markerOf(world)).toMatchObject({ endedAt: at(300), stats: { km: 3.2 } })
    expect(await world.markers.listPending()).toEqual([])
  })

  it('is tried at growing intervals, up to six hours, until the graph answers once', async () => {
    const late = note(3)
    const world = outageWorld({ store: [...seed(), late], unarchived: [late] })
    await world.handler(batchOf(late))
    const builtAt = nowIso(world)

    await ticksFor(world, 48)
    const waitsMin = world.archiveReads.slice(1).map((ms, i) => (ms - world.archiveReads[i]!) / 60_000)
    expect(waitsMin).toEqual([1, 1, 2, 4, 8, 16, 32, 64, 128, 256, ...Array(6).fill(360)])
    expect((await markerOf(world))?.pendingSince).toBe(builtAt)
    expect(shownIds(world)).toEqual([eid(1), eid(2)])

    world.graph.silent = false
    await ticksFor(world, 6)
    expect(shownIds(world)).toEqual([eid(1), eid(2), eid(3)])
    expect(await world.markers.listPending()).toEqual([])

    // the graph answered, and no tick builds the page again
    const writes = world.dataWrites(TRIP).length
    await ticksFor(world, 12)
    expect(world.dataWrites(TRIP)).toHaveLength(writes)
  })

  it('keeps the claim of the tick that built it, for as long as that tick could run', async () => {
    const world = outageWorld({ store: seed() })
    await world.handler(batchOf(seed()[1]))
    const builtAt = nowIso(world)

    world.clock.advanceSec(60)
    await world.handler(FLUSH_PENDING_EVENT, LAMBDA)
    expect(await markerOf(world)).toEqual({
      lastPublishedAt: nowIso(world),
      headEventId: eid(2),
      pendingSince: builtAt,
      retryAt: nowIso(world, 300),
      fromArchive: true,
      rev: 3, // the batch, the claim and the tick's rebuild
    })

    world.graph.silent = false
    await tickAfter(world, 299)
    expect(world.dataWrites(TRIP)).toHaveLength(2)
    await tickAfter(world, 1)
    expect(world.dataWrites(TRIP)).toHaveLength(3)
    expect(await world.markers.listPending()).toEqual([])
  })

  it('is current when the graph answers that it has no such trip', async () => {
    const world = outageWorld({ store: seed() })
    await world.handler(batchOf(seed()[1]))
    expect(await world.markers.listPending()).toEqual([{ tripId: TRIP }])

    Object.assign(world.graph, { silent: false, isNew: true })
    await tickAfter(world, 60)
    expect(world.archiveReads).toHaveLength(2)
    expect(shownIds(world)).toEqual([eid(1), eid(2)])
    expect(await world.markers.listPending()).toEqual([])
  })

  it('is current when the archive is the only source', async () => {
    const world = outageWorld({ store: [...seed(), strayNote(1)] })
    await world.archiveOnlyHandler(batchOf(seed()[1], strayNote(1)))
    expect(shownIds(world)).toEqual([eid(1), eid(2)])
    expect(strayIds(world)).toEqual([eid(101)])
    expect(await markerOf(world)).toEqual({ lastPublishedAt: nowIso(world), headEventId: eid(2), rev: 1 })
    expect(await world.markers.get(ATLAS_MARKER)).toEqual({ lastPublishedAt: nowIso(world), rev: 1 })
    expect(await world.markers.listPending()).toEqual([])
  })

  it('is logged as built from the archive, with the time of the next attempt once a tick has claimed it', async () => {
    const world = outageWorld({ store: [...seed(), strayNote(1)] })
    await world.handler(batchOf(seed()[1], strayNote(1)))
    const builtAt = nowIso(world)
    await tickAfter(world, 60)
    world.graph.silent = false
    await tickAfter(world, 60)

    const lines = world.logs
      .filter((line) => line.msg === 'built from the archive, will be built again')
      .map(({ level, tripId, page, trigger, pendingSince, retryAt }) => ({
        level, tripId, page, trigger, pendingSince, retryAt,
      }))
    const byBatch = { level: 'info', trigger: 'kafka', pendingSince: builtAt }
    const byTick = { level: 'info', trigger: 'schedule', pendingSince: builtAt, retryAt: nowIso(world) }
    expect(lines).toEqual([
      { ...byBatch, tripId: TRIP },
      { ...byBatch, page: 'atlas' },
      { ...byTick, page: 'atlas' },
      { ...byTick, tripId: TRIP },
    ])
    expect(world.logs.filter((line) => line.msg === 'rebuild left pending')).toEqual([])
  })
})

/**
 * The graph-writer retries a batch for about ten minutes and gives it up. After
 * a longer outage the graph answers and lacks those events until `just replay`.
 * No batch with them reaches the live-publisher before that.
 */
describe('a page after an outage in which the graph-writer gave events up', () => {
  const end = makeEnvelope({ eventId: eid(9), type: 'trip_end', tripId: TRIP, createdAt: at(300) })
  const givenUp = [note(3), end, strayNote(2)]

  /**
   * The trip's page and the homepage, built from the archive since the outage
   * began. Then came the captures in `lost`, and the graph has answered again
   * after three hours.
   */
  const afterLongOutage = async (lost: Envelope[]) => {
    const before = [...seed(), strayNote(1)]
    const world = outageWorld({ store: before })
    await world.handler(batchOf(...before))
    world.store.push(...lost)
    for (const { eventId } of lost) world.graph.lacks.add(eventId)
    await ticksFor(world, 3)
    world.graph.silent = false
    return world
  }

  /** The trip's status in each of the files that name it. */
  const statuses = ({ writer }: OutageWorld): string[] => {
    const index = tripsIndexSchema.parse(writer.files.get(TRIPS_INDEX_KEY))
    const atlas = atlasSchema.parse(writer.files.get(ATLAS_KEY))
    const live = liveJsonSchema.parse(writer.files.get(`trips/${TRIP}/live.json`))
    const data = dataJsonSchema.parse(writer.files.get(`trips/${TRIP}/data.json`))
    return [data.trip, live, ...index.trips, ...atlas.trips].map((entry) => entry.status)
  }

  it('keeps those events and the end of the trip, and is current after one tick', async () => {
    const world = await afterLongOutage(givenUp)
    const complete = () => {
      expect(shownIds(world)).toEqual([eid(1), eid(2), eid(3), eid(9)])
      expect(strayIds(world)).toEqual([eid(101), eid(102)])
      expect(statuses(world)).toEqual(Array(4).fill('archived'))
    }
    complete()

    const reads = world.archiveReads.length
    await ticksFor(world, 12)
    complete()
    expect(await world.markers.listPending()).toEqual([])
    expect(world.archiveReads).toHaveLength(reads + 2) // the trip's page and the homepage, once each

    // a replay puts the events in the graph and on the live-publisher's topic
    world.graph.lacks.clear()
    await world.handler(batchOf(...givenUp))
    complete()
    expect(world.archiveReads).toHaveLength(reads + 2)
  })

  it('stays pending while the archive lacks an event of the graph as well', async () => {
    const world = await afterLongOutage([note(3)])
    const newest = note(4)
    world.unarchived.add(newest.eventId)
    world.store.push(newest)
    await ticksFor(world, 3)
    expect(shownIds(world)).toEqual([eid(1), eid(2), eid(3)])
    expect(await markerOf(world)).toMatchObject({ fromArchive: true })
    expect(await world.markers.listPending()).toEqual([{ tripId: TRIP }])

    world.unarchived.clear()
    await ticksFor(world, 6)
    expect(shownIds(world)).toEqual([eid(1), eid(2), eid(3), eid(4)])
    expect(await world.markers.listPending()).toEqual([])
  })

  it('keeps everything when the graph that answers is a new one without events', async () => {
    const world = await afterLongOutage([])
    for (const { eventId } of world.store) world.graph.lacks.add(eventId)
    await ticksFor(world, 3)
    expect(shownIds(world)).toEqual([eid(1), eid(2)])
    expect(strayIds(world)).toEqual([eid(101)])
    expect(await world.markers.listPending()).toEqual([])
  })

  it('keeps the strays when a batch without one rebuilds the homepage', async () => {
    const world = await afterLongOutage([strayNote(2)])
    world.clock.advanceSec(3 * 3600) // the last tick's claim is over
    await world.handler(batchOf(seed()[1]))
    expect(strayIds(world)).toEqual([eid(101), eid(102)])
    expect(await world.markers.listPending()).toEqual([])
  })

  it('stays archived when an edit rebuilds it from a graph that lacks the trip_end', async () => {
    const world = await afterLongOutage(givenUp)
    await ticksFor(world, 3)
    expect(await markerOf(world)).toMatchObject({ endedAt: at(300) })

    const edit = makeEnvelope({
      eventId: eid(20), type: 'event_edit', tripId: TRIP, text: 'edited', createdAt: at(900), meta: { targetEventId: eid(2) },
    })
    await world.revisions.record(edit)
    world.store.push(edit)
    await world.handler(batchOf(edit))
    expect(pageOf(world).events.map((event) => event.text)).toEqual(['Outage', 'edited'])
    expect(pageOf(world).trip.endedAt).toBe(at(300))
    expect(statuses(world)).toEqual(Array(4).fill('archived'))
    expect(await markerOf(world)).toMatchObject({ endedAt: at(300) })
  })

  it('has only what the graph has after the next batch, which does not read the archive', async () => {
    const world = await afterLongOutage([note(3)])
    await ticksFor(world, 3)
    expect(shownIds(world)).toEqual([eid(1), eid(2), eid(3)])

    const reads = world.archiveReads.length
    world.store.push(note(4))
    await world.handler(batchOf(note(4)))
    expect(shownIds(world)).toEqual([eid(1), eid(2), eid(4)])
    expect(world.archiveReads).toHaveLength(reads)
  })
})

describe('a page that the debounce left pending while the graph answers', () => {
  it('is built by the next tick without a read of the archive', async () => {
    const world = outageWorld({ store: [...seed(), strayNote(1)] })
    world.graph.silent = false
    await world.handler(batchOf(...seed(), strayNote(1)))
    world.store.push(note(3), strayNote(2))
    await world.handler(batchOf(note(3), strayNote(2)))
    expect(await world.markers.listPending()).toHaveLength(2)

    await tickAfter(world, 60)
    expect(shownIds(world)).toEqual([eid(1), eid(2), eid(3)])
    expect(strayIds(world)).toEqual([eid(101), eid(102)])
    expect(await world.markers.listPending()).toEqual([])
    expect(world.archiveReads).toEqual([])
  })
})

describe('an event that arrives while its page waits for the graph', () => {
  /** An outage of three hours, at whose end a tick has built the page and claimed it for three more. */
  const afterThreeHours = async (store: Envelope[]) => {
    const world = outageWorld({ store })
    await world.handler(batchOf(...store))
    const builtAt = nowIso(world)
    await tickAfter(world, 3 * 3600)
    return { world, builtAt }
  }

  it('reaches the page on the next tick when the debounce skips it, whatever the page was still to wait', async () => {
    const { world, builtAt } = await afterThreeHours(seed())
    expect((await markerOf(world))?.retryAt).toBe(nowIso(world, 3 * 3600))

    world.graph.silent = false
    world.clock.advanceSec(10)
    world.store.push(note(3))
    await world.handler(batchOf(note(3)))
    expect(world.logs.at(-1)).toMatchObject({ msg: 'debounced', tripId: TRIP })
    expect(await markerOf(world)).toMatchObject({ pendingSince: builtAt })

    await tickAfter(world, 50)
    expect(shownIds(world)).toEqual([eid(1), eid(2), eid(3)])
    expect(await world.markers.listPending()).toEqual([])
  })

  it('reaches the homepage on the next tick in the same way', async () => {
    const { world, builtAt } = await afterThreeHours([strayNote(1)])
    expect((await world.markers.get(ATLAS_MARKER))?.retryAt).toBe(nowIso(world, 3 * 3600))

    world.graph.silent = false
    world.clock.advanceSec(10)
    world.store.push(strayNote(2))
    await world.handler(batchOf(strayNote(2)))
    expect(world.logs.at(-1)).toMatchObject({ msg: 'atlas debounced' })
    expect(await world.markers.get(ATLAS_MARKER)).toMatchObject({ pendingSince: builtAt })

    await tickAfter(world, 50)
    expect(strayIds(world)).toEqual([eid(101), eid(102)])
    expect(await world.markers.listPending()).toEqual([])
  })

  it('is on the page at once after the window, and the page stays pending since the first build', async () => {
    const { world, builtAt } = await afterThreeHours(seed())
    world.clock.advanceSec(50)
    world.store.push(note(3))
    await world.handler(batchOf(note(3)))
    expect(shownIds(world)).toEqual([eid(1), eid(2), eid(3)])
    expect(await markerOf(world)).toEqual({
      lastPublishedAt: nowIso(world),
      headEventId: eid(3),
      pendingSince: builtAt,
      fromArchive: true,
      rev: 4, // the batch, the claim, the tick's rebuild and this batch
    })

    // the graph took the event a moment ago, so the next tick asks it again
    world.graph.silent = false
    await tickAfter(world, 50)
    expect(world.archiveReads).toHaveLength(4)
    expect(await world.markers.listPending()).toEqual([])
  })

  it('makes the page current when its batch finds the graph', async () => {
    const { world } = await afterThreeHours(seed())
    world.graph.silent = false
    world.clock.advanceSec(50)
    world.store.push(note(3))
    await world.handler(batchOf(note(3)))
    expect(shownIds(world)).toEqual([eid(1), eid(2), eid(3)])
    expect(await world.markers.listPending()).toEqual([])
    expect(world.archiveReads).toHaveLength(2)
  })
})

describe('a build from the archive that loses its marker write', () => {
  it('keeps the trip end that the archive has', async () => {
    const end = makeEnvelope({ eventId: eid(9), type: 'trip_end', tripId: TRIP, createdAt: at(300) })
    const world = outageWorld({ store: [...seed(), end] })
    world.duringNextArchiveRead(() => world.markers.markPending({ tripId: TRIP }, nowIso(world)))
    await world.handler(batchOf(seed()[1]))
    expect(world.logs).toContainEqual(expect.objectContaining({ msg: 'rebuild left pending', trigger: 'kafka' }))
    expect(await markerOf(world)).toMatchObject({ endedAt: at(300), fromArchive: true })
  })

  it('leaves the page pending when a batch started it', async () => {
    const late = note(3)
    const world = outageWorld({ store: [...seed(), late], unarchived: [late] })
    world.duringNextArchiveRead(async () => {
      await world.markers.markPending({ tripId: TRIP }, nowIso(world)) // another writer
      world.clock.advanceSec(2)
    })
    await world.handler(batchOf(late))
    expect(await markerOf(world)).toEqual({ pendingSince: nowIso(world, -2), fromArchive: true, rev: 2 })
    expect(world.logs).toContainEqual(expect.objectContaining({ msg: 'rebuild left pending', trigger: 'kafka' }))

    world.graph.silent = false
    await tickAfter(world, 60)
    expect(shownIds(world)).toEqual([eid(1), eid(2), eid(3)])
    expect(await world.markers.listPending()).toEqual([])
  })

  it('is logged without `pendingSince` and `retryAt`, because the row can hold other times', async () => {
    const world = outageWorld({ store: seed() })
    const anotherWriter = () => world.markers.markPending({ tripId: TRIP }, nowIso(world))
    world.duringNextArchiveRead(anotherWriter)
    await world.handler(batchOf(seed()[1]))
    world.clock.advanceSec(60)
    world.duringNextArchiveRead(anotherWriter)
    await world.handler(FLUSH_PENDING_EVENT)

    const lines = world.logs.filter((line) => line.msg === 'built from the archive, will be built again')
    expect(lines).toMatchObject([
      { tripId: TRIP, trigger: 'kafka' },
      { tripId: TRIP, trigger: 'schedule' },
    ])
    for (const line of lines) {
      expect(line).not.toHaveProperty('pendingSince')
      expect(line).not.toHaveProperty('retryAt')
    }
  })

  it('gives up the claim when a tick started it, and the next tick builds the page', async () => {
    const world = outageWorld({ store: seed() })
    await world.handler(batchOf(seed()[1]))
    const builtAt = nowIso(world)
    world.clock.advanceSec(3 * 3600)
    world.duringNextArchiveRead(async () => {
      // the tick has read which events there are; a batch brings one more and finishes first
      world.store.push(note(3))
      await world.handler(batchOf(note(3)))
    })
    await world.handler(FLUSH_PENDING_EVENT)

    expect(shownIds(world)).toEqual([eid(1), eid(2)]) // the tick wrote last
    expect(world.logs).toContainEqual(expect.objectContaining({ msg: 'rebuild left pending', trigger: 'schedule' }))
    const marker = await markerOf(world)
    expect(marker?.pendingSince).toBe(builtAt)
    expect(marker?.retryAt).toBeUndefined()

    world.graph.silent = false
    await tickAfter(world, 60)
    expect(shownIds(world)).toEqual([eid(1), eid(2), eid(3)])
    expect(await world.markers.listPending()).toEqual([])
  })

  it.each([
    { page: 'a trip', key: { tripId: TRIP }, archived: seed(), late: note(3), shown: shownIds },
    { page: 'the homepage', key: ATLAS_MARKER, archived: [strayNote(1)], late: strayNote(2), shown: strayIds },
  ])('shortens the claim of a tick that built $page meanwhile to the timeout of the function', async (page) => {
    const { key, archived, late, shown } = page
    const world = outageWorld({ store: [...archived, late], unarchived: [late] })
    await world.handler(batchOf(...archived))
    const builtAt = nowIso(world)
    world.clock.advanceSec(3 * 3600)
    world.duringNextArchiveRead(async () => {
      // the batch is reading the archive; a tick builds the page and finishes first
      await world.handler(FLUSH_PENDING_EVENT, LAMBDA)
      expect((await world.markers.get(key))?.retryAt).toBe(nowIso(world, 3 * 3600))
    })
    await world.handler(batchOf(late), LAMBDA)

    expect(world.logs).toContainEqual(expect.objectContaining({ msg: 'rebuild left pending', trigger: 'kafka' }))
    expect(await world.markers.get(key)).toMatchObject({ pendingSince: builtAt, retryAt: nowIso(world, 300) })

    world.graph.silent = false
    await tickAfter(world, 300)
    expect(shown(world)).toEqual([...archived, late].map((env) => env.eventId))
    expect(await world.markers.listPending()).toEqual([])
  })

  it('shortens the claim of a tick that failed in the same way', async () => {
    const late = note(3)
    const world = outageWorld({ store: [...seed(), late], unarchived: [late] })
    await world.handler(batchOf(...seed()))
    world.clock.advanceSec(3 * 3600)
    world.duringNextArchiveRead(async () => {
      world.duringNextArchiveRead(async () => {
        throw new Error('the archive did not answer')
      })
      await world.handler(FLUSH_PENDING_EVENT, LAMBDA)
      expect(world.logs.at(-1)).toMatchObject({ msg: 'flush failed', retryAt: nowIso(world, 3 * 3600) })
    })
    await world.handler(batchOf(late), LAMBDA)
    expect((await markerOf(world))?.retryAt).toBe(nowIso(world, 300))

    world.graph.silent = false
    await tickAfter(world, 300)
    expect(shownIds(world)).toEqual([eid(1), eid(2), eid(3)])
    expect(await world.markers.listPending()).toEqual([])
  })

  it('leaves a claim of a tick that ends sooner as it is', async () => {
    const late = note(3)
    const world = outageWorld({ store: [...seed(), late], unarchived: [late] })
    await world.handler(batchOf(...seed()))
    world.clock.advanceSec(60)
    const claimedUntil = nowIso(world, 300)
    world.duringNextArchiveRead(async () => {
      await world.handler(FLUSH_PENDING_EVENT, LAMBDA)
      world.clock.advanceSec(20)
    })
    await world.handler(batchOf(late), LAMBDA)
    expect(world.logs).toContainEqual(expect.objectContaining({ msg: 'rebuild left pending', trigger: 'kafka' }))
    expect((await markerOf(world))?.retryAt).toBe(claimedUntil)
  })

  it('leaves a tick the time to finish, also when another batch built the page before that tick', async () => {
    const world = outageWorld({ store: seed() })
    await world.handler(batchOf(...seed()))
    world.clock.advanceSec(60)
    const [tickReads, batchEnds] = [gate(), gate()]
    let tick = Promise.resolve()
    world.duringNextArchiveRead(async () => {
      // the first batch is reading; a second one builds the page, and a tick begins after the window
      await world.handler(batchOf(note(4)), LAMBDA)
      world.clock.advanceSec(50)
      world.duringNextArchiveRead(async () => {
        tickReads.open()
        await batchEnds.opened
      })
      tick = world.handler(FLUSH_PENDING_EVENT, LAMBDA)
      await tickReads.opened
    })
    await world.handler(batchOf(note(3)), LAMBDA)
    expect(world.logs).toContainEqual(expect.objectContaining({ msg: 'rebuild left pending', trigger: 'kafka' }))

    const reads = world.archiveReads.length
    await tickAfter(world, 60) // while the first tick is at work
    expect(world.archiveReads).toHaveLength(reads)
    batchEnds.open()
    await tick

    // that tick lost its marker write to the batch, and gave up its claim
    expect((await markerOf(world))?.retryAt).toBeUndefined()
    await tickAfter(world, 60)
    expect(world.archiveReads).toHaveLength(reads + 1)
  })
})

describe('the homepage while the graph is silent', () => {
  it('stays pending with the strays of the archive, and a tick builds it from the graph', async () => {
    const world = outageWorld({ store: [strayNote(1), strayNote(2)], unarchived: [strayNote(2)] })
    await world.handler(batchOf(strayNote(2)))
    expect(strayIds(world)).toEqual([eid(101)])
    expect(await world.markers.get(ATLAS_MARKER)).toEqual({
      lastPublishedAt: nowIso(world),
      pendingSince: nowIso(world),
      fromArchive: true,
      rev: 1,
    })
    expect(await world.markers.listPending()).toEqual([ATLAS_MARKER])

    world.graph.silent = false
    await tickAfter(world, 60)
    expect(strayIds(world)).toEqual([eid(101), eid(102)])
    expect(await world.markers.get(ATLAS_MARKER)).toEqual({ lastPublishedAt: nowIso(world), rev: 3 })
    expect(await world.markers.listPending()).toEqual([])
  })

  /** When the handler rebuilt the homepage: minutes since `fromMs`, and what started the rebuild. */
  const homepageBuilds = async (world: OutageWorld, run: () => Promise<void>) => {
    const fromMs = world.clock.now
    const builds: [minute: number, trigger: unknown][] = []
    const { log } = world.deps
    const info = log!.info
    log!.info = (msg, fields) => {
      if (msg === 'atlas strays regenerated' && fields?.trigger) {
        builds.push([(world.clock.now - fromMs) / 60_000, fields.trigger])
      }
      info(msg, fields)
    }
    await run()
    log!.info = info
    return builds
  }

  it('is tried at growing intervals while a live trip sends its statistics every minute', async () => {
    const world = outageWorld({ store: [...seed(), strayNote(1)] })
    const builds = await homepageBuilds(world, async () => {
      await world.handler(batchOf(strayNote(1)))
      for (let minute = 1; minute <= 60; minute += 1) {
        world.clock.advanceSec(30)
        const stats = { schema: 'live_stats.v1', tripId: TRIP, windowEnd: at(minute * 60), km: minute / 10 }
        await world.handler(batchOf(stats), LAMBDA)
        await tickAfter(world, 30)
      }
    })
    expect(builds.map(([minute]) => minute)).toEqual([0, 1, 2, 4, 8, 16, 32])
  })

  it('keeps the claim of a tick through a batch without a stray, inside the window and after it', async () => {
    const world = outageWorld({ store: [...seed(), strayNote(1)] })
    await world.handler(batchOf(strayNote(1)))
    await tickAfter(world, 3 * 3600)
    const marker = await world.markers.get(ATLAS_MARKER)
    expect(marker?.retryAt).toBe(nowIso(world, 3 * 3600))

    for (const sec of [10, 60]) {
      world.clock.advanceSec(sec)
      await world.handler(batchOf(seed()[1]))
      expect(await world.markers.get(ATLAS_MARKER)).toEqual(marker)
    }
  })

  it('loses a stray that is deleted meanwhile, and does not get it back from a graph without the delete', async () => {
    const world = outageWorld({ store: [strayNote(1), strayNote(2), strayNote(3)], unarchived: [strayNote(3)] })
    await world.handler(batchOf(strayNote(3)))
    const builtAt = nowIso(world)
    expect(strayIds(world)).toEqual([eid(101), eid(102)])

    world.clock.advanceSec(5)
    const removal = makeEnvelope({
      eventId: eid(190), type: 'event_delete', tripId: null, createdAt: at(600), meta: { targetEventId: eid(101) },
    })
    await world.revisions.record(removal)
    await world.handler(batchOf(removal))
    expect(strayIds(world)).toEqual([eid(102)])
    expect(await world.markers.get(ATLAS_MARKER)).toMatchObject({ pendingSince: builtAt })

    world.graph.silent = false
    await tickAfter(world, 60)
    expect(strayIds(world)).toEqual([eid(102), eid(103)])
    expect(await world.markers.listPending()).toEqual([])
  })
})

describe('a trip without a page', () => {
  const startedAt = at(0)
  it.each([
    ['hidden', { startedAt, visibility: 'hidden' as const }],
    ['held', { startedAt, publishWhileLive: false }],
    ['deleted', { startedAt, visibility: 'hidden' as const, deletedAt: at(500) }],
  ])('that is %s has none after a batch, and nothing is pending', async (reason, state) => {
    const world = outageWorld({ store: seed(), states: { [TRIP]: state } })
    await world.handler(batchOf(seed()[1]))
    expect(world.writer.puts).toEqual([])
    expect(world.logs).toContainEqual(expect.objectContaining({ tripId: TRIP, trigger: 'kafka', reason }))
    expect(await markerOf(world)).toEqual({ lastPublishedAt: nowIso(world), rev: 1 })
    expect(await world.markers.listPending()).toEqual([])
    expect(world.archiveReads).toEqual([])
  })

  it('that is taken down while its page is built from the archive leaves nothing pending', async () => {
    const world = outageWorld({ store: seed() })
    world.duringNextArchiveRead(async () => void world.hidden.add(TRIP))
    await world.handler(batchOf(seed()[1]))
    expect(world.archiveReads).toHaveLength(1)
    expect(world.writer.puts).toEqual([])
    expect(await world.markers.listPending()).toEqual([])
  })

  it('that is hidden while its page waits for the graph waits no longer after the next tick', async () => {
    const world = outageWorld({ store: seed() })
    await world.handler(batchOf(seed()[1]))
    world.hidden.add(TRIP)
    await tickAfter(world, 60)
    expect(world.writer.files.has(`trips/${TRIP}/data.json`)).toBe(false)
    expect(world.archiveReads).toHaveLength(1)
    expect(await world.markers.listPending()).toEqual([])
  })

  it('that waits for its trip_start is not pending', async () => {
    const world = outageWorld({ store: [note(3)], states: {} })
    await world.handler(batchOf(note(3)))
    expect(world.logs).toContainEqual(expect.objectContaining({ msg: 'waiting for trip_start', tripId: TRIP }))
    expect(world.writer.puts).toEqual([])
    expect(await world.markers.listPending()).toEqual([])
  })
})
