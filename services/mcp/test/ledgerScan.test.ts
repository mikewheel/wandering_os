import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DynamoDBDocumentClient, ScanCommand } from '@aws-sdk/lib-dynamodb'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { mockClient } from 'aws-sdk-client-mock'
import { DELETED_EVENT_FIELDS, TRIP_VISIBILITY_FIELDS, type WithheldReason } from '@wos/shared'
import { cachedLedgerScanSource, createLedgerScanSource, type LedgerScan } from '../src/ledgerScan.js'

const started = { startedAt: '2026-07-04T09:00:00.000Z' }
const ended = { endedAt: '2026-07-08T16:00:00.000Z' }
const released = { holdReleasedAt: '2026-07-05T00:00:00.000Z' }
const deleted = { deletedAt: '2026-07-06T10:00:00.000Z' }

const eventId = (n: number): string => `0197d2a6-0000-4000-8000-${String(n).padStart(12, '0')}`
const FIX_T = Date.parse('2026-07-05T17:04:00.000Z')

/** A trip's STATE row and a revision row, as the scan returns them. */
const state = (tripId: string, fields: Record<string, unknown>) => ({
  pk: `TRIP#${tripId}`,
  sk: 'STATE',
  tripId,
  ...fields,
})
const revision = (trip: string, n: number, fields: Record<string, unknown>) => ({
  pk: `REV#${trip}`,
  sk: eventId(n),
  ...fields,
})

const ddb = mockClient(DynamoDBDocumentClient)
const source = createLedgerScanSource(
  DynamoDBDocumentClient.from(new DynamoDBClient({})),
  'ledger-table',
)

beforeEach(() => ddb.reset())

describe('createLedgerScanSource', () => {
  it('classifies every trip with the shared rule, across pages (PRD §9.3)', async () => {
    ddb
      .on(ScanCommand)
      .resolvesOnce({
        Items: [
          state('test-hidden-1', { visibility: 'hidden', ...started }),
          state('test-held-1', { publishWhileLive: false, ...started }),
        ],
        LastEvaluatedKey: { pk: 'TRIP#test-held-1', sk: 'STATE' },
      })
      .resolvesOnce({
        Items: [
          state('test-ended-1', { publishWhileLive: false, ...started, ...ended }),
          state('test-released-1', { publishWhileLive: false, ...started, ...released }),
          state('test-both-1', { visibility: 'hidden', publishWhileLive: false, ...started }),
          state('test-hidden-ended-1', {
            visibility: 'hidden',
            publishWhileLive: false,
            ...started,
            ...ended,
          }),
          state('test-open-1', { visibility: 'visible', ...started }),
          { pk: 'TRIP#junk', sk: 'STATE', junk: true, visibility: 'hidden' },
        ],
      })

    // null: friends may see the trip. A row without a trip id is skipped.
    expect((await source.load()).trips).toEqual(
      new Map<string, WithheldReason | null>([
        ['test-hidden-1', 'hidden'],
        ['test-held-1', 'held'],
        ['test-ended-1', null],
        ['test-released-1', null],
        ['test-both-1', 'hidden'],
        ['test-hidden-ended-1', 'hidden'],
        ['test-open-1', null],
      ]),
    )
    const calls = ddb.commandCalls(ScanCommand)
    expect(calls).toHaveLength(2) // paginated
    expect(calls[1]!.args[0].input.ExclusiveStartKey).toEqual({ pk: 'TRIP#test-held-1', sk: 'STATE' })
  })

  it('returns the deleted events of every trip from the same scan, across pages', async () => {
    ddb
      .on(ScanCommand)
      .resolvesOnce({
        Items: [
          revision('test-open-1', 1, { ...deleted, fixT: FIX_T }),
          state('test-open-1', started),
        ],
        LastEvaluatedKey: { pk: 'TRIP#test-open-1', sk: 'STATE' },
      })
      .resolvesOnce({
        Items: [
          revision('test-open-1', 2, { ...deleted, newCreatedAt: '2026-07-05T12:00:00.000Z' }),
          revision('UNTRIPPED', 3, { ...deleted }),
          // an edit alone deletes nothing
          revision('test-open-1', 4, { place: { lat: 1, lon: 2 } }),
        ],
      })

    await expect(source.load()).resolves.toEqual({
      trips: new Map([['test-open-1', null]]),
      deletedEvents: [
        { eventId: eventId(1), tripId: 'test-open-1', fixT: FIX_T, moved: false },
        { eventId: eventId(2), tripId: 'test-open-1', moved: true },
        { eventId: eventId(3), tripId: null, moved: false },
      ],
    })
  })

  it('asks for the STATE rows and the deletes, with the fields the shared rules read', async () => {
    ddb.on(ScanCommand).resolves({ Items: [] })
    await expect(source.load()).resolves.toEqual({ trips: new Map(), deletedEvents: [] })

    const [call] = ddb.commandCalls(ScanCommand)
    const input = call!.args[0].input
    expect(input.TableName).toBe('ledger-table')
    // never an EV# row, and no revision row that holds edits only
    expect(input.FilterExpression).toBe(
      '(begins_with(pk, :trip) AND sk = :state) OR (begins_with(pk, :revision) AND attribute_exists(deletedAt))',
    )
    expect(input.ExpressionAttributeValues).toEqual({
      ':trip': 'TRIP#',
      ':state': 'STATE',
      ':revision': 'REV#',
    })
    const projected = input
      .ProjectionExpression!.split(', ')
      .map((name) => input.ExpressionAttributeNames![name])
    // DynamoDB refuses a projection that names an attribute twice
    expect(new Set(projected).size).toBe(projected.length)
    expect(new Set(projected)).toEqual(
      new Set(['tripId', ...TRIP_VISIBILITY_FIELDS, ...DELETED_EVENT_FIELDS]),
    )
  })

  it('withholds a trip with a deletedAt tombstone as deleted, whatever else its row holds', async () => {
    ddb.on(ScanCommand).resolves({
      Items: [
        // the tombstone is written together with visibility: hidden
        state('test-deleted-1', { ...deleted, visibility: 'hidden', ...started }),
        // a trip_delete for a trip the ledger had not seen
        state('test-deleted-unseen-1', { ...deleted, visibility: 'hidden' }),
        // a late trip_start stores a hold beside the tombstone
        state('test-deleted-held-1', {
          ...deleted,
          visibility: 'hidden',
          publishWhileLive: false,
          ...started,
        }),
      ],
    })
    await expect(source.load()).resolves.toEqual({
      trips: new Map<string, WithheldReason>([
        ['test-deleted-1', 'deleted'],
        ['test-deleted-unseen-1', 'deleted'],
        ['test-deleted-held-1', 'deleted'],
      ]),
      deletedEvents: [],
    })
  })

  it('counts a trip whose trip_start is not stored yet as held, because that event can hold it', async () => {
    // Fixes sent from the outbox before the trip_start: the graph-writer has
    // stored them and left pointers and counts on STATE, and no startedAt.
    ddb.on(ScanCommand).resolves({
      Items: [
        state('test-early-1', { lastEventId: 'e1', lastGeoEventId: 'e1', count_Geo: 12 }),
        state('test-early-hidden-1', { visibility: 'hidden' }),
      ],
    })
    expect((await source.load()).trips).toEqual(
      new Map<string, WithheldReason>([
        ['test-early-1', 'held'],
        ['test-early-hidden-1', 'hidden'],
      ]),
    )
  })

  it('a failing scan throws, so every tool fails closed', async () => {
    ddb.on(ScanCommand).rejects(new Error('throttled'))
    await expect(source.load()).rejects.toThrow('throttled')
  })
})

describe('cachedLedgerScanSource', () => {
  const scanOf = (tripId: string, reason: WithheldReason): LedgerScan => ({
    trips: new Map([[tripId, reason]]),
    deletedEvents: [{ eventId: eventId(1), tripId, moved: false }],
  })

  it('keeps one scan for the TTL, trips and deleted events together, and scans again after', async () => {
    const first = scanOf('test-hidden-1', 'hidden')
    const second = scanOf('test-hidden-2', 'hidden')
    const load = vi.fn().mockResolvedValueOnce(first).mockResolvedValue(second)
    let t = 0
    const cached = cachedLedgerScanSource({ load }, 60_000, () => t)
    expect(await cached.load()).toBe(first)
    t = 59_999
    expect(await cached.load()).toBe(first)
    expect(load).toHaveBeenCalledTimes(1)
    t = 60_000
    expect(await cached.load()).toBe(second)
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('loads that overlap on a cold cache share one scan', async () => {
    const pending: ((scan: LedgerScan) => void)[] = []
    const load = vi.fn(() => new Promise<LedgerScan>((resolve) => pending.push(resolve)))
    const cached = cachedLedgerScanSource({ load }, 60_000, () => 0)
    const first = cached.load()
    const second = cached.load()
    for (const resolve of pending) resolve(scanOf('test-held-1', 'held'))
    expect(await second).toBe(await first)
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('keeps no failed scan: the next load scans again', async () => {
    const scan = scanOf('test-held-1', 'held')
    const load = vi.fn().mockRejectedValueOnce(new Error('throttled')).mockResolvedValue(scan)
    const cached = cachedLedgerScanSource({ load }, 60_000, () => 0)
    await expect(cached.load()).rejects.toThrow('throttled')
    expect(await cached.load()).toBe(scan)
    expect(load).toHaveBeenCalledTimes(2)
  })
})
