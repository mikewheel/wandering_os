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
import { DELETED_EVENT_FIELDS, deletedEventOf } from '../src/revisions.js'

const TARGET = '0197d2a6-aaaa-4bbb-8ccc-ddddeeee0001'
const SEQ = '01J0000000000000000000000A'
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
    await store.record(revision({}), {}) // nothing is known of the target
    for (const call of ddb.commandCalls(UpdateCommand)) {
      expect(call.args[0].input).toMatchObject({
        Key: { pk: 'REV#trip-1', sk: TARGET },
        UpdateExpression: 'SET deletedAt = if_not_exists(deletedAt, :deletedAt)',
        ExpressionAttributeValues: { ':deletedAt': '2026-07-03T09:00:00.000Z' },
      })
    }
  })

  it.each([
    ['came with coordinates', { t: FIX_T, located: true }, 'fixT', FIX_T],
    ['came without coordinates', { t: FIX_T, located: false }, 'fixT', null],
    ['has a row from before the API kept that', { t: FIX_T }, 'captureT', FIX_T],
  ])('writes the capture time in the same update as the delete: the event %s', async (_, capture, name, value) => {
    ddb.on(UpdateCommand).resolves({})
    await store.record(revision({}), capture)
    expect(ddb.commandCalls(UpdateCommand).map((call) => call.args[0].input)).toMatchObject([
      {
        Key: { pk: 'REV#trip-1', sk: TARGET },
        UpdateExpression:
          `SET deletedAt = if_not_exists(deletedAt, :deletedAt), ${name} = if_not_exists(${name}, :${name})`,
        ExpressionAttributeValues: { ':deletedAt': '2026-07-03T09:00:00.000Z', [`:${name}`]: value },
      },
    ])
  })

  it('stores no capture time with an edit', async () => {
    ddb.on(UpdateCommand).resolves({})
    await store.record(revision({ type: 'event_edit', text: 'fixed' }), { t: FIX_T, located: true })
    const inputs = ddb.commandCalls(UpdateCommand).map((call) => call.args[0].input)
    expect(inputs).toHaveLength(1)
    expect(JSON.stringify(inputs)).not.toContain('fixT')
  })

  it('records an edit only when it is at least as new as the stored one', async () => {
    ddb.on(UpdateCommand).resolves({})
    await store.record(revision({ type: 'event_edit', text: 'fixed', tripId: null, seq: SEQ }))
    const calls = ddb.commandCalls(UpdateCommand)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.args[0].input).toMatchObject({
      Key: { pk: 'REV#UNTRIPPED', sk: TARGET },
      UpdateExpression: 'SET #value = :value, #at = :at, #seq = :seq',
      ConditionExpression: 'attribute_not_exists(#at) OR #at < :at OR (#at = :at AND #seq <= :seq)',
      ExpressionAttributeNames: { '#value': 'text', '#at': 'editedAt', '#seq': 'editSeq' },
      ExpressionAttributeValues: {
        ':value': 'fixed',
        ':at': '2026-07-03T09:00:00.000Z',
        ':seq': SEQ,
      },
    })
  })

  it('stamps time and place apart from the text, one conditional update per field', async () => {
    ddb.on(UpdateCommand).resolves({})
    await store.record(
      revision({
        type: 'event_edit',
        text: null,
        seq: SEQ,
        meta: {
          targetEventId: TARGET,
          newCreatedAt: '2026-07-02T11:30:00-07:00',
          place: { lat: 37.8, lon: -122.4 },
        },
      }),
    )
    const inputs = ddb.commandCalls(UpdateCommand).map((call) => call.args[0].input)
    expect(inputs.map((input) => input.ExpressionAttributeNames)).toEqual([
      { '#value': 'newCreatedAt', '#at': 'timeEditedAt', '#seq': 'timeEditSeq' },
      { '#value': 'place', '#at': 'placeEditedAt', '#seq': 'placeEditSeq' },
    ])
    expect(inputs.map((input) => input.ExpressionAttributeValues)).toEqual([
      { ':value': '2026-07-02T18:30:00.000Z', ':at': '2026-07-03T09:00:00.000Z', ':seq': SEQ },
      { ':value': { lat: 37.8, lon: -122.4 }, ':at': '2026-07-03T09:00:00.000Z', ':seq': SEQ },
    ])
    for (const input of inputs) {
      expect(input).toMatchObject({
        Key: { pk: 'REV#trip-1', sk: TARGET },
        ConditionExpression: 'attribute_not_exists(#at) OR #at < :at OR (#at = :at AND #seq <= :seq)',
      })
    }
  })

  it('stores a cleared place as null, and still sends the next field after a lost race', async () => {
    ddb
      .on(UpdateCommand)
      .rejectsOnce(Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' }))
      .resolves({})
    await store.record(
      revision({
        type: 'event_edit',
        text: 'caption',
        meta: { targetEventId: TARGET, place: null },
      }),
    )
    const inputs = ddb.commandCalls(UpdateCommand).map((call) => call.args[0].input)
    expect(inputs).toHaveLength(2)
    expect(inputs[1]!.ExpressionAttributeValues![':value']).toBeNull()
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
    await store.recordDeletedFix(null, TARGET, null) // it came without coordinates
    const [tripped, untripped] = ddb.commandCalls(UpdateCommand).map((call) => call.args[0].input)
    expect(tripped).toMatchObject({
      Key: { pk: 'REV#trip-1', sk: TARGET },
      UpdateExpression: 'SET fixT = if_not_exists(fixT, :t)',
      ExpressionAttributeValues: { ':t': FIX_T },
    })
    expect(untripped).toMatchObject({
      Key: { pk: 'REV#UNTRIPPED', sk: TARGET },
      ExpressionAttributeValues: { ':t': null },
    })
  })

  it('reads a new time and place back, and a cleared place as null', async () => {
    ddb
      .on(GetCommand)
      .resolvesOnce({
        Item: { newCreatedAt: '2026-07-02T18:30:00.000Z', place: { lat: 1, lon: 2 } },
      })
      .resolvesOnce({ Item: { place: null, text: '' } })
      .resolves({ Item: { newCreatedAt: 5, place: { lat: 'north', lon: 2 } } })
    expect(await store.get('trip-1', TARGET)).toEqual({
      deleted: false,
      createdAt: '2026-07-02T18:30:00.000Z',
      place: { lat: 1, lon: 2 },
    })
    expect(await store.get('trip-1', TARGET)).toEqual({ deleted: false, text: '', place: null })
    expect(await store.get('trip-1', TARGET)).toEqual({ deleted: false })
  })

  it('reads the capture time back with the delete', async () => {
    ddb.on(GetCommand).resolves({ Item: { deletedAt: 'x', fixT: FIX_T } })
    ddb.on(QueryCommand).resolves({
      Items: [
        { sk: 'a', deletedAt: 'x', fixT: FIX_T },
        { sk: 'b', deletedAt: 'x', fixT: 'not a time', captureT: 'nor is this' },
        { sk: 'c', deletedAt: 'x', fixT: null },
        { sk: 'd', deletedAt: 'x', captureT: FIX_T },
      ],
    })
    expect(await store.get('trip-1', TARGET)).toEqual({ deleted: true, fixT: FIX_T })
    expect([...(await store.list('trip-1'))]).toEqual([
      ['a', { deleted: true, fixT: FIX_T }],
      ['b', { deleted: true }],
      ['c', { deleted: true, fixT: null }],
      ['d', { deleted: true, captureT: FIX_T }],
    ])
  })
})

describe('deletedEventOf: a deleted event read from a scanned ledger row', () => {
  const DELETED_AT = '2026-07-03T09:00:00.000Z'
  const row = (over: Record<string, unknown> = {}) => ({
    pk: 'REV#trip-1',
    sk: TARGET,
    deletedAt: DELETED_AT,
    ...over,
  })

  it.each([
    ['its capture time', { fixT: FIX_T }],
    ['that it came without coordinates', { fixT: null }],
    ['its capture time alone, on a row that leaves open whether it had coordinates', { captureT: FIX_T }],
    ['neither, until one is recorded', {}],
  ])('gives the event, its trip and %s', (_, captured) => {
    expect(deletedEventOf(row(captured))).toEqual({ eventId: TARGET, tripId: 'trip-1', ...captured })
  })

  it('reads an event outside a trip, and a trip id with a # in it', () => {
    expect(deletedEventOf(row({ pk: 'REV#UNTRIPPED' }))?.tripId).toBeNull()
    expect(deletedEventOf(row({ pk: 'REV#road#66' }))?.tripId).toBe('road#66')
  })

  it('leaves out what an edit set', () => {
    const edits = { text: 'fixed', newCreatedAt: '2026-07-02T18:30:00.000Z', place: { lat: 1, lon: 2 } }
    expect(deletedEventOf(row(edits))).toEqual({ eventId: TARGET, tripId: 'trip-1' })
  })

  it.each([
    ['an edited event without a delete', { pk: 'REV#trip-1', sk: TARGET, text: 'fixed' }],
    ['a deleted trip', { pk: 'TRIP#trip-1', sk: 'STATE', tripId: 'trip-1', deletedAt: DELETED_AT }],
    ['an event', { pk: `EV#${TARGET}`, sk: 'META', tripId: 'trip-1' }],
    ['a row without keys', { deletedAt: DELETED_AT }],
  ])('is undefined for %s', (_, item) => {
    expect(deletedEventOf(item)).toBeUndefined()
  })

  it('reads nothing outside DELETED_EVENT_FIELDS, so a scan can project them alone', () => {
    const full = row({
      fixT: FIX_T,
      captureT: FIX_T,
      text: 'fixed',
      editedAt: DELETED_AT,
      newCreatedAt: '2026-07-02T18:30:00.000Z',
      timeEditedAt: DELETED_AT,
      place: { lat: 1, lon: 2 },
      placeEditedAt: DELETED_AT,
    })
    const projected = Object.fromEntries(
      Object.entries(full).filter(([key]) => DELETED_EVENT_FIELDS.includes(key)),
    )
    expect(deletedEventOf(projected)).toEqual(deletedEventOf(full))
    expect(Object.keys(projected).sort()).toEqual(['captureT', 'deletedAt', 'fixT', 'pk', 'sk'])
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

  it('matches the DynamoDB store: text, time and place each keep their newest edit', async () => {
    const memory = createMemoryRevisionStore()
    const move = (createdAt: string, text: string | null, meta: Envelope['meta']) =>
      revision({ type: 'event_edit', createdAt, text, meta: { targetEventId: TARGET, ...meta } })
    await memory.record(
      move('2026-07-03T10:00:00.000Z', null, {
        newCreatedAt: '2026-07-02T08:00:00.000Z',
        place: { lat: 1, lon: 2 },
      }),
    )
    await memory.record(
      move('2026-07-03T09:00:00.000Z', 'older', { newCreatedAt: '2026-07-02T07:00:00.000Z' }),
    )
    await memory.record(move('2026-07-03T11:00:00.000Z', null, { place: null }))
    expect(await memory.get('trip-1', TARGET)).toEqual({
      deleted: false,
      text: 'older',
      createdAt: '2026-07-02T08:00:00.000Z',
      place: null,
    })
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

  it('matches the DynamoDB store: what a delete says of the capture, and the first value of each', async () => {
    const memory = createMemoryRevisionStore()
    const deleted = async (tripId: string, ...captures: Parameters<typeof memory.record>[1][]) => {
      for (const capture of captures) await memory.record(revision({ tripId }), capture)
      return memory.get(tripId, TARGET)
    }
    const located = { t: FIX_T, located: true }
    const unlocated = { t: FIX_T, located: false }
    expect(await deleted('located', located, undefined)).toEqual({ deleted: true, fixT: FIX_T })
    expect(await deleted('unlocated', undefined, unlocated, located)).toEqual({ deleted: true, fixT: null })
    expect(await deleted('older', { t: FIX_T }, { t: FIX_T + 1 })).toEqual({ deleted: true, captureT: FIX_T })
    await memory.recordDeletedFix('older', TARGET, null)
    expect(await memory.get('older', TARGET)).toEqual({ deleted: true, captureT: FIX_T, fixT: null })
    await memory.record(revision({ tripId: 'edited', type: 'event_edit', text: 'fixed' }), located)
    expect(await memory.get('edited', TARGET)).toEqual({ deleted: false, text: 'fixed' })
  })

  it('keeps a capture time that arrives before its delete', async () => {
    const memory = createMemoryRevisionStore()
    await memory.recordDeletedFix(null, TARGET, FIX_T)
    expect(await memory.get(null, TARGET)).toEqual({ deleted: false, fixT: FIX_T })
    await memory.record(revision({ tripId: null }))
    expect(await memory.get(null, TARGET)).toEqual({ deleted: true, fixT: FIX_T })
  })
})
