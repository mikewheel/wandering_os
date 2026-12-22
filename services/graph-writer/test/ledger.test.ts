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

const conditionalCheckFailed = () =>
  Object.assign(new Error('The conditional request failed'), {
    name: 'ConditionalCheckFailedException',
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

describe('the event as captured', () => {
  const id = '0197d2a6-0000-4000-8000-000000000001'

  it("reads the capture time and whether it had coordinates from the event's EV# row", async () => {
    ddbMock
      .on(GetCommand)
      .resolvesOnce({ Item: { createdAt: '2026-06-07T10:00:00-07:00', located: true } })
      .resolvesOnce({ Item: { pk: `EV#${id}`, sk: 'META' } })
      .resolvesOnce({})
      .resolves({ Item: { createdAt: 'not a time', located: 'yes' } })
    const ledger = makeLedger()
    expect(await ledger.captureOf(id)).toEqual({
      t: Date.parse('2026-06-07T17:00:00.000Z'),
      located: true,
    })
    // a row that a replay recreated without the API's fields, no row, unreadable values
    expect(await ledger.captureOf(id)).toEqual({})
    expect(await ledger.captureOf(id)).toEqual({})
    expect(await ledger.captureOf(id)).toEqual({})
    expect(ddbMock.commandCalls(GetCommand)[0]!.args[0].input).toMatchObject({
      Key: { pk: `EV#${id}`, sk: 'META' },
      ConsistentRead: true,
    })
  })

  it('the memory ledger reads what a test records in place of the API', async () => {
    const ledger = createMemoryWriterLedger()
    ledger.received.set(id, { createdAt: '2026-06-07T17:00:00.000Z', located: false })
    expect(await ledger.captureOf(id)).toEqual({
      t: Date.parse('2026-06-07T17:00:00.000Z'),
      located: false,
    })
    expect(await ledger.captureOf('0197d2a6-0000-4000-8000-000000000002')).toEqual({})
  })
})

/**
 * Rows the API wrote before it recorded `located` get it from the writer,
 * before an edit first changes the event's place.
 */
describe('filling in located on an older EV# row', () => {
  const id = '0197d2a6-0000-4000-8000-000000000001'

  it('writes the flag only to a row that exists and lacks it', async () => {
    await makeLedger().recordLocated(id, true)
    expect(ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input).toEqual({
      TableName: 'wos-ledger',
      Key: { pk: `EV#${id}`, sk: 'META' },
      UpdateExpression: 'SET located = :located',
      ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(located)',
      ExpressionAttributeValues: { ':located': true },
    })
  })

  it('leaves a row that has the flag, or no row, as it is', async () => {
    ddbMock.on(UpdateCommand).rejects(conditionalCheckFailed())
    await expect(makeLedger().recordLocated(id, false)).resolves.toBeUndefined()
  })

  it('throws on other ledger errors so the ESM retries the batch', async () => {
    ddbMock.on(UpdateCommand).rejects(new Error('provisioned throughput exceeded'))
    await expect(makeLedger().recordLocated(id, false)).rejects.toThrow('provisioned throughput exceeded')
  })

  it('the memory ledger fills in a row without the flag and leaves the others', async () => {
    const ledger = createMemoryWriterLedger()
    const createdAt = '2026-06-07T17:00:00.000Z'
    const t = Date.parse(createdAt)
    ledger.received.set(id, { createdAt })
    expect(await ledger.captureOf(id)).toEqual({ t })
    await ledger.recordLocated(id, true)
    await ledger.recordLocated(id, false)
    expect(await ledger.captureOf(id)).toEqual({ t, located: true })
    await ledger.recordLocated('0197d2a6-0000-4000-8000-000000000002', true)
    expect(await ledger.captureOf('0197d2a6-0000-4000-8000-000000000002')).toEqual({})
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
