import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { mockClient } from 'aws-sdk-client-mock'
import { beforeEach, describe, expect, it } from 'vitest'
import { createMemoryRevisionStore, createMemoryTripTombstoneStore, type Envelope } from '@wos/shared'
import {
  clearTripPositions,
  inScope,
  parseArgs,
  prepareLedger,
  recordRevisions,
  recordTombstones,
  sortForReplay,
  withoutDeletedTrips,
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

  it.each([
    ['--trip', ['--reset', '--trip']],
    ['--trip', ['--reset', '--trip', '']],
    ['--trip', ['--trip', '--dry-run']],
    ['--since', ['--since']],
    ['--since', ['--since', ' ']],
    ['--since', ['--since', '--reset']],
  ])('refuses %s without a value: %j', (flag, argv) => {
    expect(() => parseArgs(argv)).toThrow(`${flag} needs a value`)
  })

  it.each(['2026-07-04', '2026-07-04T18:00Z', '2026-07-04T18:00:00.000Z', '2026-07-04T18:00:00-04:00'])(
    'takes --since %s',
    (since) => {
      expect(parseArgs(['--since', since]).since).toBe(since)
    },
  )

  it.each(['yesterday', '7d', '2026', '07/04/2026', '2026-02-30', '2026-13-01', '2026-07-04T18:00:00', '2026-07-04T25:00:00Z'])(
    'refuses --since %s and shows the two forms',
    (since) => {
      expect(() => parseArgs(['--since', since])).toThrow(/2026-07-04 .*2026-07-04T18:00:00Z/)
    },
  )

  it('compares --since as an instant, and takes a date as midnight UTC', () => {
    // 03:00 UTC on July 4
    const evening = env({ createdAt: '2026-07-03T23:00:00.000-04:00' })
    expect(inScope(evening, { since: '2026-07-04' })).toBe(true)
    expect(inScope(evening, { since: '2026-07-04T02:00:00Z' })).toBe(true)
    expect(inScope(evening, { since: '2026-07-04T04:00:00Z' })).toBe(false)
    expect(inScope(env({ createdAt: '2026-07-04T00:00:00.000Z' }), { since: '2026-07-04' })).toBe(true)
    // 22:00 UTC on July 3
    expect(inScope(env({ createdAt: '2026-07-04T00:00:00.000+02:00' }), { since: '2026-07-04' })).toBe(false)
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
    expect(await clearTripPositions(ddb, 'ledger', 'unknown')).toBe(false)
    ddbMock.on(GetCommand).resolves({ Item: { pk: 'TRIP#t1', sk: 'STATE', name: 'Maine' } })
    expect(await clearTripPositions(ddb, 'ledger', 't1')).toBe(true)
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

  it('--reset clears the markers of all events and no position, because an event can have set it since', async () => {
    await prepareLedger(ddb, 'ledger', trips, { reset: true, dryRun: false })
    expect(updates().map((u) => u.UpdateExpression)).toEqual(Array(4).fill('REMOVE graphedAt'))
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

describe('deleted trips', () => {
  const id = (n: number) => `0197d2a6-0000-4000-8000-${String(n).padStart(12, '0')}`
  const tripDelete = (n: number, tripId: string, createdAt = '2026-08-13T15:00:00.000Z') =>
    env({ eventId: id(n), type: 'trip_delete', tripId, createdAt })
  const kept = [env({ eventId: id(1), tripId: 'trip-kept' }), env({ eventId: id(2), tripId: null })]
  const ofDeleted = [
    env({ eventId: id(3), type: 'trip_start', tripId: 'trip-gone', text: 'Gone' }),
    env({ eventId: id(4), tripId: 'trip-gone', text: 'a note' }),
    env({ eventId: id(5), type: 'event_edit', tripId: 'trip-gone', text: 'x', meta: { targetEventId: id(4) } }),
  ]

  it('leaves out the events of a deleted trip and sends its trip_delete', () => {
    const deletion = tripDelete(6, 'trip-gone')
    const { send, leftOut } = withoutDeletedTrips([...kept, ...ofDeleted, deletion], [deletion])
    expect(send.map((e) => e.eventId)).toEqual([id(1), id(2), id(6)])
    expect(leftOut).toBe(3)
  })

  it('leaves out the events in scope of a trip whose trip_delete is outside the scope', () => {
    // `--since` after the delete: the trip_delete is not sent, its trip's later uploads are left out
    const { send, leftOut } = withoutDeletedTrips([...kept, ofDeleted[1]!], [tripDelete(6, 'trip-gone')])
    expect(send).toEqual(kept)
    expect(leftOut).toBe(1)
  })

  it('records the tombstone of every archived trip_delete, the first time kept', async () => {
    const store = createMemoryTripTombstoneStore()
    const count = await recordTombstones(store, [
      tripDelete(6, 'trip-gone'),
      tripDelete(7, 'trip-gone', '2026-08-14T15:00:00.000Z'),
      tripDelete(8, 'trip-also-gone'),
    ])
    expect(count).toBe(2)
    expect(store.deletedAt).toEqual(
      new Map([
        ['trip-gone', '2026-08-13T15:00:00.000Z'],
        ['trip-also-gone', '2026-08-13T15:00:00.000Z'],
      ]),
    )
  })

  describe('in the ledger, before anything is sent', () => {
    beforeEach(() => {
      ddbMock.reset()
      ddbMock.on(GetCommand).resolves({})
      ddbMock.on(UpdateCommand).resolves({})
    })
    const updates = () => ddbMock.commandCalls(UpdateCommand).map((call) => call.args[0].input)
    const tombstone = (tripId: string) => ({
      TableName: 'ledger',
      Key: { pk: `TRIP#${tripId}`, sk: 'STATE' },
      UpdateExpression: 'SET tripId = :tripId, deletedAt = if_not_exists(deletedAt, :at), visibility = :hidden',
      ExpressionAttributeValues: { ':tripId': tripId, ':at': '2026-08-13T15:00:00.000Z', ':hidden': 'hidden' },
    })

    it('records the tombstones first, also without --reset and for a trip outside the scope', async () => {
      const deletes = [tripDelete(6, 'trip-gone'), tripDelete(7, 'trip-outside')]
      const remove = env({ eventId: id(9), tripId: 'trip-kept', type: 'event_delete', meta: { targetEventId: id(1) } })
      await prepareLedger(ddb, 'ledger', [...kept, remove, deletes[0]!], { reset: false, dryRun: false }, deletes)
      expect(updates().slice(0, 2)).toEqual([tombstone('trip-gone'), tombstone('trip-outside')])
      expect(updates()[2]!.Key).toEqual({ pk: 'REV#trip-kept', sk: id(1) })
    })

    it('and before --reset clears the markers and positions, which keeps the tombstone', async () => {
      const deletes = [tripDelete(6, 'trip-gone')]
      await prepareLedger(ddb, 'ledger', [...kept, deletes[0]!], { reset: true, dryRun: false }, deletes)
      expect(updates()[0]).toEqual(tombstone('trip-gone'))
      expect(updates().slice(1).every((u) => !String(u.UpdateExpression).includes('deletedAt'))).toBe(true)
    })

    it('needs the ledger table when the archive holds a trip_delete', async () => {
      await expect(
        prepareLedger(ddb, undefined, kept, { reset: false, dryRun: false }, [tripDelete(6, 'trip-gone')]),
      ).rejects.toThrow('WOS_LEDGER_TABLE')
    })
  })
})
