import { describe, expect, it } from 'vitest'
import { TOPICS, createLogger, geoOf, type Envelope, type GraphClient, type KafkaRecord } from '@wos/shared'
import {
  createArchiveStraySource,
  createArchiveTripSource,
  createFallbackStraySource,
  createFallbackTripSource,
  createGraphStraySource,
  createGraphTripSource,
  dataJsonSchema,
  atlasSchema,
  type ArchiveReader,
} from '@wos/publisher'
import { createGraphWriterHandler } from '../../graph-writer/src/handler.js'
import { createMemoryWriterLedger } from '../../graph-writer/src/ledger.js'
import { createLivePublisherHandler } from '../src/live.js'
import { ATLAS_MARKER } from '../src/markers.js'
import { at, eid, esmEvent, fakeWorld, makeEnvelope } from './helpers.js'

/**
 * AuraDB is paused, and the owner changes a published trip. The API has every
 * edit and delete in the ledger, the archiver in the archive, and the
 * graph-writer fails on the batch until it goes to the dead-letter queue.
 */

const TRIP = 'test-live-revised-graph-down'
const HARBOR = { lat: 44.3876, lon: -68.2039 }
const PIER = { lat: 44.391, lon: -68.209 }

const captured = (n: number, type: Envelope['type'], sec: number, over: Partial<Envelope> = {}): Envelope =>
  makeEnvelope({ eventId: eid(n), type, tripId: TRIP, createdAt: at(sec), ...over })
const change = (n: number, type: 'event_edit' | 'event_delete', target: number, over: Partial<Envelope> = {}): Envelope =>
  makeEnvelope({
    eventId: eid(n), type, tripId: TRIP, createdAt: at(1000 + n), ...over,
    meta: { targetEventId: eid(target), ...over.meta },
  })

/** A graph that refuses every call, as AuraDB does while it is paused. */
const refuse = async (): Promise<never> => {
  throw new Error('ServiceUnavailable: no routing servers available')
}
const unreachable: GraphClient = { read: refuse, transaction: refuse, close: async () => {} }

/** The archive of what is in `store`. The archiver does not read the topic of Flink's stays. */
function archiveOf(store: Envelope[]): ArchiveReader {
  const keyOf = (env: Envelope) => `events/${env.eventId}/event.json`
  return {
    async *listEventKeys() {
      yield* store.filter((env) => env.type !== 'stay').map(keyOf)
    },
    get: async (key) => JSON.stringify(store.find((env) => keyOf(env) === key)),
  }
}

/** The live-publisher over a graph that refuses every call, with the archive of `world.store`. */
function publisherOver(world: ReturnType<typeof fakeWorld>) {
  const archive = archiveOf(world.store)
  const log = createLogger('live-publisher', () => {})
  return createLivePublisherHandler({
    ...world.deps,
    publish: {
      ...world.deps.publish,
      source: createFallbackTripSource(createGraphTripSource(unreachable), createArchiveTripSource(archive), log),
    },
    strays: createFallbackStraySource(createGraphStraySource(unreachable), createArchiveStraySource(archive), log),
  })
}

/**
 * Sends the changes as the API, the archiver and Kafka do, and returns what
 * the graph-writer forwarded in each of the eleven deliveries of the batch.
 */
async function send(world: ReturnType<typeof fakeWorld>, changes: Envelope[]): Promise<KafkaRecord[][]> {
  for (const env of changes) {
    const target = world.store.find(({ eventId }) => eventId === env.meta.targetEventId)!
    await world.revisions.record(env, { t: Date.parse(target.createdAt), located: geoOf(target) !== null })
  }
  world.store.push(...changes)
  const forwarded: KafkaRecord[][] = []
  const graphWriter = createGraphWriterHandler({
    ports: {
      graph: unreachable,
      ledger: createMemoryWriterLedger(),
      revisions: world.revisions,
      produceBotJob: async () => {},
    },
    forward: async (records) => {
      forwarded.push(records)
    },
    log: createLogger('graph-writer', () => {}),
  })
  const batch = esmEvent(changes.map((value) => ({ value, topic: TOPICS.events })))
  for (let delivery = 0; delivery < 11; delivery += 1) {
    await expect(graphWriter(batch)).rejects.toThrow('ServiceUnavailable')
  }
  return forwarded
}

const asBatch = (records: KafkaRecord[]) =>
  esmEvent(records.map((record) => ({ value: JSON.parse(record.value) as unknown })))

describe('edits and deletes while the graph is unreachable', () => {
  it('reach the trip page and the CDN from the failing batch, and every retry repeats the same', async () => {
    const world = fakeWorld({
      store: [
        captured(1, 'trip_start', 0, { text: 'Maine' }),
        captured(2, 'location_stream', 60, { meta: HARBOR }),
        captured(3, 'photo', 90, { text: 'harbor', meta: { s3Key: 'assets/3.jpg' } }),
        captured(4, 'note', 120, { text: 'coffee' }),
        captured(5, 'stay', 30, { meta: { ...HARBOR, start: at(30), end: at(600), durationMin: 10 } }),
        captured(6, 'stay', 700, { meta: { ...PIER, start: at(700), end: at(1300), durationMin: 10 } }),
      ],
    })
    // the page as it was before the pause
    await createLivePublisherHandler(world.deps)(esmEvent([{ value: world.store[3]! }]))
    await world.writer.putJson(`trips/${TRIP}/assets/${eid(3)}.jpg`, 'jpeg', 'immutable')
    const pageOf = (body: unknown) => dataJsonSchema.parse(body)
    const before = pageOf(world.dataWrites(TRIP)[0])
    expect(before.events.map((event) => event.id)).toEqual([eid(1), eid(3), eid(4)])
    expect(before.stays.map((stay) => stay.start)).toEqual([at(30), at(700)])

    const forwarded = await send(world, [
      change(50, 'event_delete', 3),
      change(51, 'event_edit', 4, { meta: { newCreatedAt: at(40), place: PIER } }),
      change(52, 'event_delete', 2),
    ])
    expect(forwarded).toHaveLength(11)
    const live = publisherOver(world)
    for (const records of forwarded) await live(asBatch(records))

    const [, page, ...repeats] = world.dataWrites(TRIP).map(pageOf)
    // the photo is gone, and the note stands at its new time and place
    expect(page!.events.map((event) => [event.id, event.t, event.coords])).toEqual([
      [eid(1), at(0), [PIER.lon, PIER.lat]],
      [eid(4), at(40), [PIER.lon, PIER.lat]],
    ])
    // the route is the note alone
    expect(page!.route.coordinates).toEqual([[PIER.lon, PIER.lat]])
    // the stay around the deleted fix went with it, and the page keeps the other, which the archive lacks
    expect(page!.stays).toEqual([
      { coords: [PIER.lon, PIER.lat], start: at(700), end: at(1300), durationMin: 10 },
    ])
    expect([...world.writer.files.keys()].filter((key) => key.includes(eid(3)))).toEqual([])

    // each retry costs one rebuild with the same result, and repeats the requests to the CDN
    expect(repeats).toEqual(Array(10).fill(page))
    const requests = [eid(3), eid(2)].map((id) => ({
      path: `/trips/${TRIP}/assets/${id}*`,
      reference: `delete-${id}`,
    }))
    expect(world.invalidations).toEqual(Array(11).fill(requests).flat())

    // the page waits for the graph, and a tick builds it again
    expect(await world.markers.listPending()).toEqual([{ tripId: TRIP }])
  })

  it('reach the homepage strays the same way', async () => {
    const world = fakeWorld({
      store: [
        captured(21, 'photo', 0, { tripId: null, text: 'gull', meta: { s3Key: 'assets/21.jpg' } }),
        captured(22, 'note', 60, { tripId: null, text: 'fog' }),
      ],
    })
    const live = publisherOver(world)
    await live(esmEvent([{ value: world.store[1]! }]))

    const forwarded = await send(world, [
      change(60, 'event_delete', 21, { tripId: null }),
      change(61, 'event_edit', 22, { tripId: null, text: 'sea fog' }),
    ])
    for (const records of forwarded) await live(asBatch(records))

    const { strays } = atlasSchema.parse(world.writer.files.get('atlas/data.json'))
    expect(strays.map((stray) => [stray.eventId, stray.text])).toEqual([[eid(22), 'sea fog']])
    // the first retry changes the file, and the others find nothing to change
    expect(world.writer.puts.filter(({ key }) => key === 'atlas/data.json')).toHaveLength(2)
    expect(world.invalidations).toEqual(
      Array(11).fill({ path: `/atlas/assets/${eid(21)}*`, reference: `delete-${eid(21)}` }),
    )
    expect(await world.markers.listPending()).toEqual([ATLAS_MARKER])
  })
})
