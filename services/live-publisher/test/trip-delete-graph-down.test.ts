import { afterEach, describe, expect, it } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import {
  CloudFrontClient,
  CreateInvalidationCommand,
  type CreateInvalidationCommandInput,
} from '@aws-sdk/client-cloudfront'
import {
  TOPICS,
  createLogger,
  createMemoryRevisionStore,
  withheldReason,
  type Envelope,
  type GraphClient,
  type KafkaRecord,
} from '@wos/shared'
import { ATLAS_KEY, TRIPS_INDEX_KEY, atlasSchema, tripsIndexSchema } from '@wos/publisher'
import { createGraphWriterHandler } from '../../graph-writer/src/handler.js'
import { createMemoryWriterLedger } from '../../graph-writer/src/ledger.js'
import { depsFromEnv } from '../src/handler.js'
import { createLivePublisherHandler } from '../src/live.js'
import { at, eid, esmEvent, fakeWorld, makeEnvelope, type FakeWorld } from './helpers.js'

const TRIP = 'test-live-graph-down'
const OTHER = 'test-live-graph-kept'

const seed = (tripId: string, base: number): Envelope[] => [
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

const deletion = makeEnvelope({ eventId: eid(50), type: 'trip_delete', tripId: TRIP, createdAt: at(600) })

const tripFiles = (world: FakeWorld) => [...world.writer.files.keys()].filter((key) => key.startsWith(`trips/${TRIP}/`))
const indexIds = (world: FakeWorld) =>
  tripsIndexSchema.parse(world.writer.files.get(TRIPS_INDEX_KEY)).trips.map((t) => t.id)
const atlasIds = (world: FakeWorld) => atlasSchema.parse(world.writer.files.get(ATLAS_KEY)).trips.map((t) => t.id)

/** A graph that refuses every call, as AuraDB does while it is paused. */
const unreachable: GraphClient = {
  read: async () => {
    throw new Error('ServiceUnavailable: no routing servers available')
  },
  transaction: async () => {
    throw new Error('ServiceUnavailable: no routing servers available')
  },
  close: async () => {},
}

/**
 * CloudFront's documented answer to CreateInvalidation (API_InvalidationBatch):
 * a request with a CallerReference already sent and the same paths creates
 * nothing and returns the earlier invalidation; with other paths it fails
 * with InvalidationBatchAlreadyExists.
 */
function cloudFrontModel() {
  const made = new Map<string, string>()
  const mock = mockClient(CloudFrontClient)
  mock.on(CreateInvalidationCommand).callsFake((input: CreateInvalidationCommandInput) => {
    const { CallerReference, Paths } = input.InvalidationBatch!
    const paths = JSON.stringify(Paths)
    const earlier = made.get(CallerReference!)
    if (earlier !== undefined && earlier !== paths) {
      throw Object.assign(new Error('InvalidationBatchAlreadyExists'), { name: 'InvalidationBatchAlreadyExists' })
    }
    made.set(CallerReference!, paths)
    return { Invalidation: { Id: `I-${CallerReference}`, Status: 'InProgress' } }
  })
  return { mock, made }
}

describe('a trip_delete while the graph is unreachable', () => {
  afterEach(() => {
    mockClient(CloudFrontClient).restore()
  })

  it('reaches the live-publisher from the failing graph-writer batch, which takes the page down', async () => {
    // the trip's page is up next to another trip's
    const world = fakeWorld({ store: [...seed(TRIP, 0), ...seed(OTHER, 100)] })
    // the ledger table both functions read; the API wrote no tombstone in this run
    const ledger = createMemoryWriterLedger()
    const cloudFront = cloudFrontModel()
    const { invalidate } = depsFromEnv({
      WOS_WEB_BUCKET: 'web',
      WOS_ASSETS_BUCKET: 'assets',
      WOS_ZONES_TABLE: 'zones',
      WOS_LEDGER_TABLE: 'ledger',
      WOS_ARCHIVE_BUCKET: 'archive',
      WOS_DISTRIBUTION_ID: 'E2TESTDIST',
    })
    const live = createLivePublisherHandler({
      ...world.deps,
      publish: {
        ...world.deps.publish,
        withheldReason: async (tripId) => withheldReason(await ledger.getTripState(tripId)),
      },
      invalidate,
    })
    await live(esmEvent([{ value: seed(TRIP, 0)[3]! }, { value: seed(OTHER, 100)[3]! }]))
    await world.writer.putJson(`trips/${TRIP}/assets/${eid(3)}.jpg`, 'jpeg', 'immutable')
    expect(indexIds(world).sort()).toEqual([OTHER, TRIP].sort())

    const forwarded: KafkaRecord[][] = []
    const graphWriter = createGraphWriterHandler({
      ports: { graph: unreachable, ledger, revisions: createMemoryRevisionStore(), produceBotJob: async () => {} },
      forward: async (records) => {
        forwarded.push(records)
      },
      log: createLogger('graph-writer', () => {}),
    })
    // The ESM delivers the failing batch again until it gives up and sends
    // the batch's metadata to the dead-letter queue: eleven deliveries here.
    const batch = esmEvent([{ value: deletion, topic: TOPICS.events }])
    for (let delivery = 0; delivery < 11; delivery += 1) {
      await expect(graphWriter(batch)).rejects.toThrow('ServiceUnavailable')
    }

    // each delivery put the trip_delete on wos.graphed.v1
    const onGraphed = forwarded.filter((records) => records.length > 0)
    expect(onGraphed.map((records) => records.map((record) => record.value))).toEqual(
      Array(11).fill([JSON.stringify(deletion)]),
    )
    for (const records of onGraphed) {
      await live(esmEvent(records.map((record) => ({ value: JSON.parse(record.value) as unknown }))))
    }

    expect(tripFiles(world)).toEqual([])
    expect(indexIds(world)).toEqual([OTHER])
    expect(atlasIds(world)).toEqual([OTHER])
    expect(world.dataWrites(TRIP)).toHaveLength(1)
    expect(world.writer.files.has(`trips/${OTHER}/data.json`)).toBe(true)

    // Every takedown sends the same request, so CloudFront makes one invalidation.
    const requests = cloudFront.mock.commandCalls(CreateInvalidationCommand).map((call) => call.args[0].input)
    expect(requests).toHaveLength(11)
    expect(new Set(requests.map((input) => JSON.stringify(input))).size).toBe(1)
    expect(requests[0]).toEqual({
      DistributionId: 'E2TESTDIST',
      InvalidationBatch: {
        CallerReference: `trip-delete-${TRIP}`,
        Paths: { Quantity: 1, Items: [`/trips/${TRIP}/*`] },
      },
    })
    expect([...cloudFront.made.keys()]).toEqual([`trip-delete-${TRIP}`])
  })
})
