import { beforeEach, describe, expect, it } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { createDdbWriterLedger, createMemoryWriterLedger } from '../src/ledger.js'

const ddbMock = mockClient(DynamoDBDocumentClient)

const makeLedger = () =>
  createDdbWriterLedger(DynamoDBDocumentClient.from(new DynamoDBClient({})), 'wos-ledger')

beforeEach(() => {
  ddbMock.reset()
  ddbMock.on(UpdateCommand).resolves({})
})

/**
 * Same zombie-row hazard as the archiver's archivedAt stamp: the CI smoke
 * test deletes its fixture row the moment graphedAt appears, so a duplicate
 * Kafka delivery after that sees hasGraphed() === false, re-graphs the event,
 * and an unconditioned markGraphed would resurrect the row as a partial
 * pk/sk/graphedAt item.
 *
 * Dropping the stamp when the row is gone is replay-safe (§6.3):
 * `replay --reset` clears graphedAt with an unconditioned UpdateItem, which
 * (re)creates a missing row, so the conditioned stamp still lands on the
 * replay path. A row-less event replayed WITHOUT --reset is re-graphed every
 * pass, which is harmless — all graph writes are MERGEs (§6.2, splice
 * included) so node/edge state converges, and the only real row-deletion
 * path (the smoke fixture) is untripped: no spine, pointer, or count writes.
 */
describe('markGraphed zombie-row guard', () => {
  const conditionalCheckFailed = () =>
    Object.assign(new Error('The conditional request failed'), {
      name: 'ConditionalCheckFailedException',
    })

  it('conditions the stamp on the row still existing, so it never re-creates a deleted item', async () => {
    await makeLedger().markGraphed('0197d2a6-0000-4000-8000-000000000001')
    const update = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input
    expect(update.Key).toEqual({ pk: 'EV#0197d2a6-0000-4000-8000-000000000001', sk: 'META' })
    expect(update.ConditionExpression).toBe('attribute_exists(pk)')
  })

  it('drops the stamp when the row was already deleted', async () => {
    ddbMock.on(UpdateCommand).rejects(conditionalCheckFailed())
    await expect(
      makeLedger().markGraphed('0197d2a6-0000-4000-8000-000000000001'),
    ).resolves.toBeUndefined()
  })

  it('still throws on other ledger errors so the ESM retries the batch', async () => {
    ddbMock.on(UpdateCommand).rejects(new Error('provisioned throughput exceeded'))
    await expect(
      makeLedger().markGraphed('0197d2a6-0000-4000-8000-000000000001'),
    ).rejects.toThrow('provisioned throughput exceeded')
  })
})

describe('trip state writes', () => {
  it('replaces every recomputed field, removing the ones that no longer exist', async () => {
    await makeLedger().replaceRecomputed('trip-1', {
      lastEventId: 'e1',
      lastEventT: 5,
      lastEventSeq: '',
      firstEventId: 'e1',
      firstEventT: 5,
      firstEventSeq: '',
    })
    const update = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input
    expect(update.Key).toEqual({ pk: 'TRIP#trip-1', sk: 'STATE' })
    expect(update.UpdateExpression).toBe(
      'SET lastEventId = :lastEventId, lastEventT = :lastEventT, lastEventSeq = :lastEventSeq, ' +
        'firstEventId = :firstEventId, firstEventT = :firstEventT, firstEventSeq = :firstEventSeq ' +
        'REMOVE lastGeoEventId, lastGeoEventT, lastGeoEventSeq, lastGeoLat, lastGeoLon, summary',
    )
  })

  it('writes a false field, such as the hold from publish while live', async () => {
    await makeLedger().updateTripState({ tripId: 'trip-1', publishWhileLive: false })
    const update = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input
    expect(update.UpdateExpression).toBe(
      'SET tripId = :tripId, #publishWhileLive = :publishWhileLive',
    )
    expect(update.ExpressionAttributeValues).toEqual({
      ':tripId': 'trip-1',
      ':publishWhileLive': false,
    })
  })

  it('only removes when the trip has no events left', async () => {
    await makeLedger().replaceRecomputed('trip-1', {})
    const update = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input
    expect(update.UpdateExpression).toMatch(/^REMOVE lastEventId, /)
    expect(update.ExpressionAttributeValues).toBeUndefined()
  })
})

describe('a deleted trip', () => {
  it('reads the trip row strongly consistently, tombstone included', async () => {
    ddbMock.on(GetCommand).resolves({
      Item: {
        pk: 'TRIP#trip-1',
        sk: 'STATE',
        tripId: 'trip-1',
        name: 'Maine',
        visibility: 'hidden',
        deletedAt: '2026-08-13T15:00:00.000Z',
      },
    })
    const state = await makeLedger().getTripState('trip-1')
    expect(ddbMock.commandCalls(GetCommand)[0]!.args[0].input).toEqual({
      TableName: 'wos-ledger',
      Key: { pk: 'TRIP#trip-1', sk: 'STATE' },
      ConsistentRead: true,
    })
    expect(state).toMatchObject({ tripId: 'trip-1', deletedAt: '2026-08-13T15:00:00.000Z' })
  })

  it('records the tombstone with the shared store: the first time kept, the trip hidden', async () => {
    await makeLedger().recordTripDeleted('trip-1', '2026-08-13T15:00:00Z')
    expect(ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input).toEqual({
      TableName: 'wos-ledger',
      Key: { pk: 'TRIP#trip-1', sk: 'STATE' },
      UpdateExpression:
        'SET tripId = :tripId, deletedAt = if_not_exists(deletedAt, :at), visibility = :hidden',
      ExpressionAttributeValues: {
        ':tripId': 'trip-1',
        ':at': '2026-08-13T15:00:00.000Z',
        ':hidden': 'hidden',
      },
    })
  })

  it('the memory ledger keeps the first time too', async () => {
    const ledger = createMemoryWriterLedger()
    await ledger.updateTripState({ tripId: 'trip-1', name: 'Maine', lastEventId: 'e1' })
    await ledger.recordTripDeleted('trip-1', '2026-08-13T15:00:00Z')
    await ledger.recordTripDeleted('trip-1', '2026-08-14T15:00:00.000Z')
    expect(await ledger.getTripState('trip-1')).toEqual({
      tripId: 'trip-1',
      name: 'Maine',
      lastEventId: 'e1',
      deletedAt: '2026-08-13T15:00:00.000Z',
    })
  })
})
