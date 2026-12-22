import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { REQUEST_ID_HEADER, SOURCE_TOPIC_HEADER, type Envelope, type GraphClient } from '@wos/shared'
import { handler } from '../src/handler.js'

// The deployed handler builds its own dependencies on the first batch; the
// Kafka producer, the graph and DynamoDB are replaced.
const { producer, graph } = vi.hoisted(() => ({
  producer: { send: vi.fn(async (_record: unknown) => []) },
  graph: {
    read: async () => [],
    transaction: async <T>(fn: (run: () => Promise<never[]>) => Promise<T>) => fn(async () => []),
    close: async () => {},
  },
}))
vi.mock('@wos/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@wos/shared')>()),
  getProducer: vi.fn(async () => producer),
  createGraphClient: vi.fn(() => graph as unknown as GraphClient),
}))
vi.mock('../src/schema.js', () => ({ ensureGraphRules: vi.fn(async () => {}) }))

const ddbMock = mockClient(DynamoDBDocumentClient)
const REQUEST_ID = 'Ix2rChLRIAMEZIw='

const ask: Envelope = {
  schema: 1,
  eventId: '0197d2a6-0000-4000-8000-000000000105',
  type: 'note',
  createdAt: '2026-06-03T18:05:00.000Z',
  tzOffsetMin: null,
  tripId: null,
  streamSessionId: null,
  text: '@bot what was that bridge?',
  meta: {},
}

const esmEvent = (envelope: Envelope, headers: Record<string, string>) => ({
  records: {
    'wos.events.v1-3': [
      {
        topic: 'wos.events.v1',
        partition: 3,
        offset: 1339,
        timestamp: 0,
        timestampType: 'CREATE_TIME',
        key: null,
        value: Buffer.from(JSON.stringify(envelope)).toString('base64'),
        headers: Object.entries(headers).map(([name, value]) => ({ [name]: [...Buffer.from(value)] })),
      },
    ],
  },
})

beforeEach(() => {
  vi.stubEnv('WOS_GRAPH_URI', 'bolt://graph.test:7687')
  vi.stubEnv('WOS_KAFKA_BROKERS', 'broker.test:9092')
  vi.stubEnv('WOS_LEDGER_TABLE', 'wos-ledger')
  vi.spyOn(console, 'log').mockImplementation(() => {})
  ddbMock.reset()
  ddbMock.onAnyCommand().resolves({})
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('the deployed graph-writer handler', () => {
  it('on a cold start forwards a trip_delete before it creates the uniqueness rules or writes', async () => {
    vi.resetModules()
    const { handler: cold } = await import('../src/handler.js')
    const { ensureGraphRules } = await import('../src/schema.js')
    const order: string[] = []
    vi.mocked(ensureGraphRules).mockImplementation(async () => {
      order.push('rules')
    })
    producer.send.mockImplementation(async (record: unknown) => {
      order.push(`send ${(record as { topic: string }).topic}`)
      return []
    })
    const transaction = vi.spyOn(graph, 'transaction').mockImplementation(async () => {
      order.push('graph')
      throw new Error('ServiceUnavailable: no routing servers available')
    })
    const tripDelete: Envelope = {
      ...ask,
      eventId: '0197d2a6-0000-4000-8000-000000000301',
      type: 'trip_delete',
      tripId: 'test-takedown',
      text: null,
    }

    await expect(cold(esmEvent(tripDelete, {}))).rejects.toThrow('ServiceUnavailable')
    expect(order).toEqual(['send wos.graphed.v1', 'rules', 'graph'])
    transaction.mockRestore()
    producer.send.mockReset()
  })

  it('sends the bot job and the forwarded record with the request id header of the @bot note', async () => {
    await handler(esmEvent(ask, { [REQUEST_ID_HEADER]: REQUEST_ID }))

    expect(producer.send.mock.calls.map(([record]) => record)).toEqual([
      expect.objectContaining({
        topic: 'wos.bot.jobs.v1',
        messages: [expect.objectContaining({ headers: { [REQUEST_ID_HEADER]: REQUEST_ID } })],
      }),
      expect.objectContaining({
        topic: 'wos.graphed.v1',
        messages: [
          expect.objectContaining({
            headers: { [REQUEST_ID_HEADER]: REQUEST_ID, [SOURCE_TOPIC_HEADER]: 'wos.events.v1' },
          }),
        ],
      }),
    ])
  })
})
