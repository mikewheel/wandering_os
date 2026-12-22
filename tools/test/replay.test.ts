import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { mockClient } from 'aws-sdk-client-mock'
import { beforeEach, describe, expect, it } from 'vitest'
import { createMemoryRevisionStore, type Envelope } from '@wos/shared'
import {
  clearTripPositions,
  inScope,
  parseArgs,
  prepareLedger,
  recordRevisions,
  sortForReplay,
} from '../src/replay.js'

const env = (partial: Partial<Envelope>): Envelope => ({
  schema: 1,
  eventId: '0197d2a6-0000-4000-8000-000000000001',
  type: 'note',
  createdAt: '2026-06-03T18:00:00.000Z',
  tzOffsetMin: null,
  tripId: 'trip-1',
  streamSessionId: null,
  text: null,
  meta: {},
  ...partial,
})

describe('replay scope + ordering (PRD §6.3)', () => {
  it('filters by trip and since', () => {
    expect(inScope(env({}), {})).toBe(true)
    expect(inScope(env({}), { trip: 'trip-1' })).toBe(true)
    expect(inScope(env({}), { trip: 'trip-2' })).toBe(false)
    expect(inScope(env({}), { since: '2026-06-03T00:00:00Z' })).toBe(true)
    expect(inScope(env({}), { since: '2026-06-04T00:00:00Z' })).toBe(false)
  })

  it('sorts by seq — the order the bus originally saw', () => {
    const a = env({ eventId: 'a'.padEnd(36, '0'), seq: '01ARZ3NDEKTSV4RRFFQ69G5FAV' })
    const b = env({ eventId: 'b'.padEnd(36, '0'), seq: '01ARZ3NDEKTSV4RRFFQ69G5FB0' })
    expect(sortForReplay([b, a]).map((e) => e.seq)).toEqual([a.seq, b.seq])
  })

  it('parses flags and rejects unknown ones', () => {
    expect(parseArgs(['--trip', 't1', '--reset', '--dry-run'])).toEqual({
      trip: 't1',
      reset: true,
      dryRun: true,
    })
    expect(() => parseArgs(['--nope'])).toThrow(/unknown argument/)
  })
})

const ddbMock = mockClient(DynamoDBDocumentClient)
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))

describe('ledger changes before a replay', () => {
  beforeEach(() => {
    ddbMock.reset()
    ddbMock.on(GetCommand).resolves({})
    ddbMock.on(UpdateCommand).resolves({})
  })
  const updates = () => ddbMock.commandCalls(UpdateCommand).map((call) => call.args[0].input)

  it('clears the positions and counts of a trip and leaves the rest of its row', async () => {
    ddbMock.on(GetCommand).resolves({
      Item: {
        pk: 'TRIP#t1', sk: 'STATE', tripId: 't1', name: 'Maine', visibility: 'hidden', summary: 'x',
        lastEventId: 'e', lastEventT: 1, lastEventSeq: 's', lastGeoEventId: 'g', lastGeoLat: 1, lastGeoLon: 2,
        firstEventId: 'f', firstEventT: 0, lastPublishedAt: 'kept', count_Note: 3, count_Stay: 1,
      },
    })
    await clearTripPositions(ddb, 'ledger', 't1')
    const [update] = updates()
    expect(update!.Key).toEqual({ pk: 'TRIP#t1', sk: 'STATE' })
    expect(Object.values(update!.ExpressionAttributeNames!).sort()).toEqual([
      'count_Note', 'count_Stay', 'firstEventId', 'firstEventT', 'lastEventId', 'lastEventSeq',
      'lastEventT', 'lastGeoEventId', 'lastGeoLat', 'lastGeoLon',
    ])
    expect(update!.UpdateExpression).toMatch(/^REMOVE #\w+(, #\w+)+$/)
  })

  it('leaves the hold, its release and the end of a trip (PRD §9.3)', async () => {
    ddbMock.on(GetCommand).resolves({
      Item: {
        pk: 'TRIP#t1', sk: 'STATE', tripId: 't1', startedAt: '2026-07-04T16:00:00.000Z',
        publishWhileLive: false, holdReleasedAt: '2026-07-05T00:00:00.000Z',
        endedAt: '2026-07-08T16:00:00.000Z', lastEventId: 'e', count_Note: 3,
      },
    })
    await clearTripPositions(ddb, 'ledger', 't1')
    expect(Object.values(updates()[0]!.ExpressionAttributeNames!).sort()).toEqual([
      'count_Note',
      'lastEventId',
    ])
  })

  it('writes nothing for a trip without a row or without positions', async () => {
    await clearTripPositions(ddb, 'ledger', 'unknown')
    ddbMock.on(GetCommand).resolves({ Item: { pk: 'TRIP#t1', sk: 'STATE', name: 'Maine' } })
    await clearTripPositions(ddb, 'ledger', 't1')
    expect(updates()).toEqual([])
  })

  it('records every archived edit and delete', async () => {
    const store = createMemoryRevisionStore()
    const target = '0197d2a6-0000-4000-8000-000000000009'
    const count = await recordRevisions(store, [
      env({}),
      env({ type: 'event_delete', meta: { targetEventId: target } }),
    ])
    expect(count).toBe(1)
    expect(await store.get('trip-1', target)).toEqual({ deleted: true })
  })

  const trips = [env({}), env({ tripId: 'trip-2' }), env({ tripId: 'trip-2' }), env({ tripId: null })]
  const positionReads = () => ddbMock.commandCalls(GetCommand).map((call) => call.args[0].input.Key!.pk)

  it('--reset clears the markers of all events and the positions of each trip once', async () => {
    await prepareLedger(ddb, 'ledger', trips, { reset: true, dryRun: false })
    expect(updates().filter((u) => u.UpdateExpression === 'REMOVE graphedAt')).toHaveLength(4)
    expect(positionReads()).toEqual(['TRIP#trip-1', 'TRIP#trip-2'])
  })

  it('--reset --since keeps the positions, because earlier events are not sent again', async () => {
    await prepareLedger(ddb, 'ledger', trips, { reset: true, dryRun: false, since: '2026-01-01' })
    expect(updates()).toHaveLength(4)
    expect(positionReads()).toEqual([])
  })

  it('without --reset only records edits and deletes', async () => {
    await prepareLedger(ddb, 'ledger', trips, { reset: false, dryRun: false })
    expect(updates()).toEqual([])
    const remove = env({ type: 'event_delete', meta: { targetEventId: trips[0]!.eventId } })
    await prepareLedger(ddb, 'ledger', [...trips, remove], { reset: false, dryRun: false })
    expect(updates()).toHaveLength(1)
  })

  it('needs the ledger table for --reset and for edits and deletes', async () => {
    const remove = env({ type: 'event_delete', meta: { targetEventId: trips[0]!.eventId } })
    await expect(prepareLedger(ddb, undefined, trips, { reset: true, dryRun: false })).rejects.toThrow('WOS_LEDGER_TABLE')
    await expect(prepareLedger(ddb, undefined, [remove], { reset: false, dryRun: false })).rejects.toThrow('WOS_LEDGER_TABLE')
    await prepareLedger(ddb, undefined, trips, { reset: false, dryRun: false })
  })
})
