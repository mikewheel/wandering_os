import { beforeEach, describe, expect, it } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'
import {
  createDdbRevisionStore,
  createMemoryRevisionStore,
  envelopeSchema,
  type Envelope,
} from '../src/index.js'

const TARGET = '0197d2a6-aaaa-4bbb-8ccc-ddddeeee0001'
const FIX_T = Date.parse('2026-07-02T17:04:00.000Z')
const ddb = mockClient(DynamoDBDocumentClient)
const store = createDdbRevisionStore(DynamoDBDocumentClient.from(new DynamoDBClient({})), 'ledger')

const revision = (over: Partial<Envelope>): Envelope =>
  envelopeSchema.parse({
    schema: 1,
    eventId: '0197d2a6-aaaa-4bbb-8ccc-ddddeeee0009',
    type: 'event_delete',
    createdAt: '2026-07-03T09:00:00.000Z',
    tripId: 'trip-1',
    meta: { targetEventId: TARGET },
    ...over,
  })

beforeEach(() => ddb.reset())

describe('revision store (DynamoDB)', () => {
  it('records a delete once and keeps the first time on a repeat', async () => {
    ddb.on(UpdateCommand).resolves({})
    await store.record(revision({}))
    expect(ddb.commandCalls(UpdateCommand)[0]!.args[0].input).toMatchObject({
      Key: { pk: 'REV#trip-1', sk: TARGET },
      UpdateExpression: 'SET deletedAt = if_not_exists(deletedAt, :at)',
    })
  })

  it('records an edit only when it is at least as new as the stored one', async () => {
    ddb.on(UpdateCommand).resolves({})
    await store.record(revision({ type: 'event_edit', text: 'fixed', tripId: null }))
    const input = ddb.commandCalls(UpdateCommand)[0]!.args[0].input
    expect(input.Key).toEqual({ pk: 'REV#UNTRIPPED', sk: TARGET })
    expect(input.ConditionExpression).toContain('editedAt < :at')
  })

  it('treats a lost edit race as done, and surfaces other failures', async () => {
    const env = revision({ type: 'event_edit', text: 'old' })
    ddb
      .on(UpdateCommand)
      .rejectsOnce(Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' }))
      .rejects(new Error('throttled'))
    await expect(store.record(env)).resolves.toBeUndefined()
    await expect(store.record(env)).rejects.toThrow('throttled')
  })

  it('ignores events that are not revisions', async () => {
    await store.record(revision({ type: 'note', text: 'hi', meta: {} }))
    expect(ddb.calls()).toHaveLength(0)
  })

  it('reads one revision, strongly consistent', async () => {
    ddb.on(GetCommand).resolvesOnce({ Item: { deletedAt: 'x', text: 'y' } }).resolves({})
    expect(await store.get('trip-1', TARGET.toUpperCase())).toEqual({ deleted: true, text: 'y' })
    expect(await store.get('trip-1', TARGET)).toBeUndefined()
    expect(ddb.commandCalls(GetCommand)[0]!.args[0].input).toMatchObject({
      Key: { pk: 'REV#trip-1', sk: TARGET },
      ConsistentRead: true,
    })
  })

  it('lists every page of a trip', async () => {
    ddb
      .on(QueryCommand)
      .resolvesOnce({ Items: [{ sk: 'a', deletedAt: 'x' }], LastEvaluatedKey: { pk: 'p', sk: 'a' } })
      .resolves({ Items: [{ sk: 'b', text: 'new' }] })
    expect([...(await store.list('trip-1'))]).toEqual([
      ['a', { deleted: true }],
      ['b', { deleted: false, text: 'new' }],
    ])
  })

  it('records the capture time of a deleted fix once and keeps it on a repeat', async () => {
    ddb.on(UpdateCommand).resolves({})
    await store.recordDeletedFix('trip-1', TARGET.toUpperCase(), FIX_T)
    await store.recordDeletedFix(null, TARGET, FIX_T)
    const [tripped, untripped] = ddb.commandCalls(UpdateCommand).map((call) => call.args[0].input)
    expect(tripped).toMatchObject({
      Key: { pk: 'REV#trip-1', sk: TARGET },
      UpdateExpression: 'SET fixT = if_not_exists(fixT, :t)',
      ExpressionAttributeValues: { ':t': FIX_T },
    })
    expect(untripped!.Key).toEqual({ pk: 'REV#UNTRIPPED', sk: TARGET })
  })

  it('reads the capture time back with the delete', async () => {
    ddb.on(GetCommand).resolves({ Item: { deletedAt: 'x', fixT: FIX_T } })
    ddb.on(QueryCommand).resolves({
      Items: [
        { sk: 'a', deletedAt: 'x', fixT: FIX_T },
        { sk: 'b', deletedAt: 'x', fixT: 'not a time' },
      ],
    })
    expect(await store.get('trip-1', TARGET)).toEqual({ deleted: true, fixT: FIX_T })
    expect([...(await store.list('trip-1'))]).toEqual([
      ['a', { deleted: true, fixT: FIX_T }],
      ['b', { deleted: true }],
    ])
  })
})

describe('revision store (memory)', () => {
  it('matches the DynamoDB store: newest edit wins, scoped by trip', async () => {
    const memory = createMemoryRevisionStore()
    await memory.record(
      revision({ type: 'event_edit', text: 'new', createdAt: '2026-07-04T00:00:00.000Z' }),
    )
    await memory.record(revision({ type: 'event_edit', text: 'old' }))
    await memory.record(revision({ type: 'note', text: 'n', meta: {} }))
    expect(await memory.get('trip-1', TARGET)).toEqual({ deleted: false, text: 'new' })
    expect(await memory.get(null, TARGET)).toBeUndefined()
    expect((await memory.list('trip-1')).size).toBe(1)
  })

  it('matches the DynamoDB store: the first capture time of a deleted fix is kept', async () => {
    const memory = createMemoryRevisionStore()
    await memory.record(revision({}))
    await memory.recordDeletedFix('trip-1', TARGET.toUpperCase(), FIX_T)
    await memory.recordDeletedFix('trip-1', TARGET, FIX_T + 60_000)
    expect(await memory.get('trip-1', TARGET)).toEqual({ deleted: true, fixT: FIX_T })
    expect([...(await memory.list('trip-1'))]).toEqual([[TARGET, { deleted: true, fixT: FIX_T }]])
    expect(await memory.get(null, TARGET)).toBeUndefined()
    expect((await memory.list(null)).size).toBe(0)
  })

  it('keeps a capture time that arrives before its delete', async () => {
    const memory = createMemoryRevisionStore()
    await memory.recordDeletedFix(null, TARGET, FIX_T)
    expect(await memory.get(null, TARGET)).toEqual({ deleted: false, fixT: FIX_T })
    await memory.record(revision({ tripId: null }))
    expect(await memory.get(null, TARGET)).toEqual({ deleted: true, fixT: FIX_T })
  })
})
