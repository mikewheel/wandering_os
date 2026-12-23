import { describe, expect, it, vi } from 'vitest'
import { DynamoDBDocumentClient, ScanCommand } from '@aws-sdk/lib-dynamodb'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { mockClient } from 'aws-sdk-client-mock'
import { TRIP_VISIBILITY_FIELDS, type WithheldReason } from '@wos/shared'
import {
  cachedWithheldTripSource,
  createLedgerWithheldTripSource,
  hiddenTripsFor,
  mcpWithheldReason,
} from '../src/hiddenTrips.js'

const started = { startedAt: '2026-07-04T09:00:00.000Z' }
const ended = { endedAt: '2026-07-08T16:00:00.000Z' }
const released = { holdReleasedAt: '2026-07-05T00:00:00.000Z' }
const deleted = { deletedAt: '2026-07-06T10:00:00.000Z' }

describe('createLedgerWithheldTripSource (UNPUBLISH plan step 4, PRD §9.3)', () => {
  it('scans every TRIP#…/STATE row and classifies it with the shared rule, across pages', async () => {
    const ddbMock = mockClient(DynamoDBDocumentClient)
    ddbMock
      .on(ScanCommand)
      .resolvesOnce({
        Items: [
          { tripId: 'test-hidden-1', visibility: 'hidden', ...started },
          { tripId: 'test-held-1', publishWhileLive: false, ...started },
        ],
        LastEvaluatedKey: { pk: 'TRIP#test-held-1', sk: 'STATE' },
      })
      .resolvesOnce({
        Items: [
          { tripId: 'test-ended-1', publishWhileLive: false, ...started, ...ended },
          { tripId: 'test-released-1', publishWhileLive: false, ...started, ...released },
          { tripId: 'test-both-1', visibility: 'hidden', publishWhileLive: false, ...started },
          {
            tripId: 'test-hidden-ended-1',
            visibility: 'hidden',
            publishWhileLive: false,
            ...started,
            ...ended,
          },
          { tripId: 'test-open-1', visibility: 'visible', ...started },
          { junk: true, visibility: 'hidden' },
        ],
      })

    const source = createLedgerWithheldTripSource(
      DynamoDBDocumentClient.from(new DynamoDBClient({})),
      'ledger-table',
    )
    // null: friends may see the trip. A row without a trip id is skipped.
    await expect(source.load()).resolves.toEqual(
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

    const first = ddbMock.commandCalls(ScanCommand)[0]!.args[0].input
    expect(first.TableName).toBe('ledger-table')
    // every STATE overlay row and never an EV# item; the shared rule picks the withheld ones
    expect(first.FilterExpression).toBe('begins_with(pk, :trip) AND sk = :state')
    expect(first.ExpressionAttributeValues).toEqual({ ':trip': 'TRIP#', ':state': 'STATE' })
    // the trip id and every field the shared rule reads, so a field it gains reaches the scan
    const projected = first.ProjectionExpression!.split(', ').map(
      (name) => first.ExpressionAttributeNames![name],
    )
    expect(projected).toEqual(['tripId', ...TRIP_VISIBILITY_FIELDS])
    expect(ddbMock.commandCalls(ScanCommand)).toHaveLength(2) // paginated
  })

  it('withholds a trip with a deletedAt tombstone as deleted, whatever else its row holds', async () => {
    const ddbMock = mockClient(DynamoDBDocumentClient)
    ddbMock.on(ScanCommand).resolves({
      Items: [
        // the tombstone is written together with visibility: hidden
        { tripId: 'test-deleted-1', ...deleted, visibility: 'hidden', ...started },
        // a trip_delete for a trip the ledger had not seen
        { tripId: 'test-deleted-unseen-1', ...deleted, visibility: 'hidden' },
        // a late trip_start stores a hold beside the tombstone
        {
          tripId: 'test-deleted-held-1',
          ...deleted,
          visibility: 'hidden',
          publishWhileLive: false,
          ...started,
        },
      ],
    })
    const source = createLedgerWithheldTripSource(
      DynamoDBDocumentClient.from(new DynamoDBClient({})),
      'ledger-table',
    )
    await expect(source.load()).resolves.toEqual(
      new Map<string, WithheldReason>([
        ['test-deleted-1', 'deleted'],
        ['test-deleted-unseen-1', 'deleted'],
        ['test-deleted-held-1', 'deleted'],
      ]),
    )
    const input = ddbMock.commandCalls(ScanCommand)[0]!.args[0].input
    expect(Object.values(input.ExpressionAttributeNames!)).toContain('deletedAt')
  })

  it('counts a trip whose trip_start is not stored yet as held, because that event can hold it', async () => {
    // Fixes sent from the outbox before the trip_start: the graph-writer has
    // stored them and left pointers and counts on STATE, and no startedAt.
    const ddbMock = mockClient(DynamoDBDocumentClient)
    ddbMock.on(ScanCommand).resolves({
      Items: [
        { tripId: 'test-early-1', lastEventId: 'e1', lastGeoEventId: 'e1', count_Geo: 12 },
        { tripId: 'test-early-hidden-1', visibility: 'hidden' },
      ],
    })
    const source = createLedgerWithheldTripSource(
      DynamoDBDocumentClient.from(new DynamoDBClient({})),
      'ledger-table',
    )
    await expect(source.load()).resolves.toEqual(
      new Map<string, WithheldReason>([
        ['test-early-1', 'held'],
        ['test-early-hidden-1', 'hidden'],
      ]),
    )
  })

  // STATE rows as the scan returns them, other attributes included
  it.each<[Record<string, unknown>, WithheldReason | null]>([
    [{ ...started }, null],
    [{}, 'held'],
    [{ lastEventId: 'e1', count_Note: 1 }, 'held'],
    [{ publishWhileLive: false, ...started }, 'held'],
    [{ publishWhileLive: false, ...started, ...ended }, null],
    [{ visibility: 'hidden' }, 'hidden'],
    [{ visibility: 'hidden', ...started }, 'hidden'],
    [{ ...deleted }, 'deleted'],
    [{ ...deleted, visibility: 'hidden', ...started, ...ended }, 'deleted'],
  ])('mcpWithheldReason(%o) is %s', (state, expected) => {
    expect(mcpWithheldReason(state)).toBe(expected)
  })

  it('an empty ledger yields an empty map', async () => {
    const ddbMock = mockClient(DynamoDBDocumentClient)
    ddbMock.on(ScanCommand).resolves({ Items: [] })
    const source = createLedgerWithheldTripSource(
      DynamoDBDocumentClient.from(new DynamoDBClient({})),
      'ledger-table',
    )
    await expect(source.load()).resolves.toEqual(new Map())
  })

  it('a failing scan throws, so every tool fails closed', async () => {
    const ddbMock = mockClient(DynamoDBDocumentClient)
    ddbMock.on(ScanCommand).rejects(new Error('throttled'))
    const source = createLedgerWithheldTripSource(
      DynamoDBDocumentClient.from(new DynamoDBClient({})),
      'ledger-table',
    )
    await expect(source.load()).rejects.toThrow('throttled')
  })
})

describe('hiddenTripsFor: who may see a withheld trip', () => {
  const withheld = {
    load: async () =>
      new Map<string, WithheldReason | null>([
        ['test-deleted-1', 'deleted'],
        ['test-hidden-1', 'hidden'],
        ['test-held-1', 'held'],
        ['test-open-1', null],
      ]),
  }

  it('the owner sees a held trip; hidden and deleted trips stay withheld from the owner too', async () => {
    await expect(hiddenTripsFor('owner', withheld).load()).resolves.toEqual(
      new Set(['test-deleted-1', 'test-hidden-1']),
    )
  })

  it.each(['friend', 'public', undefined] as const)(
    'role %s gets deleted, hidden and held trips withheld',
    async (role) => {
      await expect(hiddenTripsFor(role, withheld).load()).resolves.toEqual(
        new Set(['test-deleted-1', 'test-hidden-1', 'test-held-1']),
      )
    },
  )

  it.each(['friend', 'public', undefined] as const)(
    'role %s may see only the trips whose STATE row the rule shows as visible',
    async (role) => {
      // a trip with no row in the scan, such as one newer than the cached scan, is not among them
      await expect(hiddenTripsFor(role, withheld).visible?.()).resolves.toEqual(new Set(['test-open-1']))
    },
  )

  it('the owner may see a trip the scan does not know', () => {
    expect(hiddenTripsFor('owner', withheld).visible).toBeUndefined()
  })

  it.each(['owner', 'friend', 'public'] as const)(
    'role %s gets a reason added to the shared rule later withheld',
    async (role) => {
      // a reason this module does not know yet
      const later = { load: async () => new Map([['test-later-1', 'expired' as WithheldReason]]) }
      await expect(hiddenTripsFor(role, later).load()).resolves.toEqual(new Set(['test-later-1']))
    },
  )
})

describe('cachedWithheldTripSource', () => {
  it('caches for the TTL and reloads after — same shape as the zone loader', async () => {
    const load = vi.fn().mockResolvedValue(new Map([['test-hidden-1', 'hidden']]))
    let t = 0
    const source = cachedWithheldTripSource({ load }, 60_000, () => t)
    await expect(source.load()).resolves.toEqual(new Map([['test-hidden-1', 'hidden']]))
    t = 59_999
    await source.load()
    expect(load).toHaveBeenCalledTimes(1)
    t = 60_000
    await source.load()
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('loads that overlap on a cold cache share one scan', async () => {
    const pending: ((withheld: Map<string, WithheldReason | null>) => void)[] = []
    const load = vi.fn(
      () => new Promise<Map<string, WithheldReason | null>>((resolve) => pending.push(resolve)),
    )
    const source = cachedWithheldTripSource({ load }, 60_000, () => 0)
    const first = source.load()
    const second = source.load()
    for (const resolve of pending) resolve(new Map([['test-held-1', 'held']]))
    expect(await second).toBe(await first)
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('keeps no failed scan: the next load scans again', async () => {
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error('throttled'))
      .mockResolvedValue(new Map([['test-held-1', 'held']]))
    const source = cachedWithheldTripSource({ load }, 60_000, () => 0)
    await expect(source.load()).rejects.toThrow('throttled')
    await expect(source.load()).resolves.toEqual(new Map([['test-held-1', 'held']]))
    expect(load).toHaveBeenCalledTimes(2)
  })
})
