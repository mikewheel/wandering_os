import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import { GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3'
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { newSeq, type Envelope } from '@wos/shared'
import { replay } from '../src/replay.js'

// replay() runs as `just replay` does; the archive bucket, the ledger and the Kafka producer are replaced.
const producer = vi.hoisted(() => ({
  connect: vi.fn(async () => {}),
  send: vi.fn(async (_record: { messages: { value: string }[] }) => [] as unknown[]),
  disconnect: vi.fn(async () => {}),
}))
vi.mock('@wos/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@wos/shared')>()),
  createKafka: vi.fn(() => ({ producer: () => producer })),
}))

const s3Mock = mockClient(S3Client)
const ddbMock = mockClient(DynamoDBDocumentClient)

const id = (n: number) => `0197d2a6-0000-4000-8000-${String(n).padStart(12, '0')}`
let received = 0
const archived = (n: number, partial: Partial<Envelope>): Envelope => ({
  schema: 1,
  eventId: id(n),
  type: 'note',
  createdAt: '2026-08-10T15:00:00.000Z',
  tzOffsetMin: null,
  tripId: null,
  streamSessionId: null,
  text: null,
  meta: {},
  seq: newSeq(Date.UTC(2026, 7, 10) + (received += 1) * 60_000),
  ...partial,
})

// In receipt order: a trip and its delete, a note the phone captured into the trip after the
// delete was sent from elsewhere, and another trip.
const archive = [
  archived(1, { type: 'trip_start', tripId: 'trip-gone', text: 'Gone' }),
  archived(2, { tripId: 'trip-gone', text: 'harbor' }),
  archived(3, { type: 'trip_delete', tripId: 'trip-gone', createdAt: '2026-08-13T15:00:00.000Z' }),
  archived(4, { tripId: 'trip-gone', text: 'still capturing', createdAt: '2026-08-16T09:00:00.000Z' }),
  archived(5, { type: 'trip_start', tripId: 'trip-kept', text: 'Kept', createdAt: '2026-08-20T09:00:00.000Z' }),
  archived(6, { tripId: 'trip-kept', text: 'lake', createdAt: '2026-08-20T10:00:00.000Z' }),
]

/** Ledger writes and Kafka sends, in the order replay() made them. */
let calls: string[] = []

beforeEach(() => {
  vi.stubEnv('WOS_ARCHIVE_BUCKET', 'wos-archive')
  vi.stubEnv('WOS_LEDGER_TABLE', 'wos-ledger')
  vi.stubEnv('WOS_KAFKA_BROKERS', 'broker.test:9092')
  vi.spyOn(console, 'log').mockImplementation(() => {})
  calls = []
  const keyOf = (env: Envelope) => `events/2026/08/10/${env.eventId}/event.json`
  s3Mock.reset()
  s3Mock.on(ListObjectsV2Command).resolves({ Contents: archive.map((env) => ({ Key: keyOf(env) })) })
  s3Mock.on(GetObjectCommand).callsFake((input: { Key: string }) => {
    const env = archive.find((e) => keyOf(e) === input.Key)!
    return { Body: { transformToString: async () => JSON.stringify(env) } }
  })
  ddbMock.reset()
  ddbMock.on(GetCommand).resolves({})
  ddbMock.on(UpdateCommand).callsFake((input: { Key: { pk: string }; UpdateExpression: string }) => {
    calls.push(`ledger ${input.Key.pk} ${input.UpdateExpression.includes('deletedAt') ? 'tombstone' : 'other'}`)
    return {}
  })
  producer.send.mockReset()
  producer.send.mockImplementation(async (record) => {
    for (const message of record.messages) calls.push(`send ${(JSON.parse(message.value) as Envelope).eventId}`)
    return []
  })
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('replay of an archive with a deleted trip', () => {
  it('records the tombstone of a trip outside --trip before it sends the trip in scope', async () => {
    await replay(['--trip', 'trip-kept'])

    expect(calls).toEqual(['ledger TRIP#trip-gone tombstone', `send ${id(5)}`, `send ${id(6)}`])
  })

  it('with --since after the delete, records the tombstone and leaves out the trip\'s later events', async () => {
    await replay(['--since', '2026-08-15T00:00:00.000Z'])

    expect(calls).toEqual(['ledger TRIP#trip-gone tombstone', `send ${id(5)}`, `send ${id(6)}`])
  })

  it('sends the trip_delete in scope, and none of the trip\'s other events', async () => {
    await replay([])

    expect(calls).toEqual([
      'ledger TRIP#trip-gone tombstone',
      `send ${id(3)}`,
      `send ${id(5)}`,
      `send ${id(6)}`,
    ])
  })

  it('records nothing when no archived event matches', async () => {
    await expect(replay(['--trip', 'typo'])).rejects.toThrow('no archived event matches')

    expect(calls).toEqual([])
  })

  it('records the tombstone when only later events of the deleted trip match', async () => {
    await replay(['--trip', 'trip-gone', '--since', '2026-08-15'])

    expect(calls).toEqual(['ledger TRIP#trip-gone tombstone'])
  })
})
