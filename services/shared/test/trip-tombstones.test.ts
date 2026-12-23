import { beforeEach, describe, expect, it } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import {
  createDdbTripTombstoneStore,
  createMemoryTripTombstoneStore,
  deletedTripIds,
  envelopeSchema,
  type Envelope,
} from '../src/index.js'

const ddb = mockClient(DynamoDBDocumentClient)
const store = createDdbTripTombstoneStore(DynamoDBDocumentClient.from(new DynamoDBClient({})), 'ledger')

let n = 0x100
const event = (over: Partial<Envelope>): Envelope =>
  envelopeSchema.parse({
    schema: 1,
    eventId: `0197d2a6-aaaa-4bbb-8ccc-dddd0000${(n++).toString(16).padStart(4, '0')}`,
    type: 'note',
    createdAt: '2026-07-02T12:00:00.000Z',
    tripId: 'trip-1',
    ...over,
  })

beforeEach(() => ddb.reset())

describe('trip tombstones (DynamoDB)', () => {
  it('records the first time of a delete on the trip row and hides the trip in the same write', async () => {
    ddb.on(UpdateCommand).resolves({})
    await store.record('trip-1', '2026-07-03T02:00:00-07:00')
    expect(ddb.commandCalls(UpdateCommand)[0]!.args[0].input).toEqual({
      TableName: 'ledger',
      Key: { pk: 'TRIP#trip-1', sk: 'STATE' },
      UpdateExpression:
        'SET tripId = :tripId, deletedAt = if_not_exists(deletedAt, :at), visibility = :hidden',
      ExpressionAttributeValues: {
        ':tripId': 'trip-1',
        ':at': '2026-07-03T09:00:00.000Z',
        ':hidden': 'hidden',
      },
    })
  })

  it('reads the row consistently and answers whether it has a tombstone', async () => {
    ddb
      .on(GetCommand)
      .resolvesOnce({ Item: { pk: 'TRIP#trip-1', sk: 'STATE', deletedAt: '2026-07-03T09:00:00.000Z' } })
      .resolvesOnce({ Item: { pk: 'TRIP#trip-2', sk: 'STATE', visibility: 'hidden' } })
      .resolvesOnce({})
    expect(await store.isDeleted('trip-1')).toBe(true)
    expect(await store.isDeleted('trip-2')).toBe(false) // hidden by the owner, not deleted
    expect(await store.isDeleted('trip-3')).toBe(false)
    expect(ddb.commandCalls(GetCommand)[0]!.args[0].input).toEqual({
      TableName: 'ledger',
      Key: { pk: 'TRIP#trip-1', sk: 'STATE' },
      ConsistentRead: true,
      ProjectionExpression: 'deletedAt',
    })
  })

  it('surfaces a failing write or read, so the caller retries', async () => {
    ddb.on(UpdateCommand).rejects(new Error('throttled'))
    ddb.on(GetCommand).rejects(new Error('throttled'))
    await expect(store.record('trip-1', '2026-07-03T09:00:00.000Z')).rejects.toThrow('throttled')
    await expect(store.isDeleted('trip-1')).rejects.toThrow('throttled')
  })
})

describe('trip tombstones (memory)', () => {
  it('keeps the first time, as the DynamoDB store does', async () => {
    const memory = createMemoryTripTombstoneStore()
    expect(await memory.isDeleted('trip-1')).toBe(false)
    await memory.record('trip-1', '2026-07-03T02:00:00-07:00')
    await memory.record('trip-1', '2026-07-04T09:00:00.000Z')
    expect(await memory.isDeleted('trip-1')).toBe(true)
    expect(await memory.isDeleted('trip-2')).toBe(false)
    expect(memory.deletedAt).toEqual(new Map([['trip-1', '2026-07-03T09:00:00.000Z']]))
  })
})

describe('deletedTripIds', () => {
  it('names every trip that has a trip_delete among the envelopes', () => {
    const all = [
      event({}),
      event({ type: 'trip_delete', tripId: 'trip-2', text: null }),
      event({ tripId: 'trip-3' }),
      event({ type: 'trip_delete', tripId: 'trip-4', text: null }),
      event({ type: 'trip_delete', tripId: 'trip-4', text: null }),
      event({ tripId: null }),
    ]
    expect(deletedTripIds(all)).toEqual(new Set(['trip-2', 'trip-4']))
    expect(deletedTripIds([])).toEqual(new Set())
  })
})
