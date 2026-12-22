import { describe, expect, it, vi } from 'vitest'
import { DynamoDBDocumentClient, ScanCommand } from '@aws-sdk/lib-dynamodb'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { mockClient } from 'aws-sdk-client-mock'
import { cachedHiddenTripSource, createLedgerHiddenTripSource } from '../src/hiddenTrips.js'

describe('createLedgerHiddenTripSource (UNPUBLISH plan step 4)', () => {
  it('scans TRIP#…/STATE rows with visibility=hidden into a set, across pages', async () => {
    const ddbMock = mockClient(DynamoDBDocumentClient)
    ddbMock
      .on(ScanCommand)
      .resolvesOnce({
        Items: [{ tripId: 'test-hidden-1' }],
        LastEvaluatedKey: { pk: 'TRIP#test-hidden-1', sk: 'STATE' },
      })
      .resolvesOnce({ Items: [{ tripId: 'test-hidden-2' }, { junk: true }] })

    const source = createLedgerHiddenTripSource(
      DynamoDBDocumentClient.from(new DynamoDBClient({})),
      'ledger-table',
    )
    await expect(source.load()).resolves.toEqual(new Set(['test-hidden-1', 'test-hidden-2']))

    const first = ddbMock.commandCalls(ScanCommand)[0]!.args[0].input
    expect(first.TableName).toBe('ledger-table')
    // the filter keys off the STATE overlay rows only, never EV# items
    expect(first.FilterExpression).toContain('visibility')
    expect(first.ExpressionAttributeValues).toMatchObject({
      ':trip': 'TRIP#',
      ':state': 'STATE',
      ':hidden': 'hidden',
    })
    expect(ddbMock.commandCalls(ScanCommand)).toHaveLength(2) // paginated
  })

  it('a deleted trip is in the hidden set: rows with a deletedAt tombstone match too', async () => {
    const ddbMock = mockClient(DynamoDBDocumentClient)
    ddbMock.on(ScanCommand).resolves({ Items: [{ tripId: 'test-deleted-1' }] })
    const source = createLedgerHiddenTripSource(
      DynamoDBDocumentClient.from(new DynamoDBClient({})),
      'ledger-table',
    )
    await expect(source.load()).resolves.toEqual(new Set(['test-deleted-1']))
    expect(ddbMock.commandCalls(ScanCommand)[0]!.args[0].input.FilterExpression).toBe(
      'begins_with(pk, :trip) AND sk = :state AND (visibility = :hidden OR attribute_exists(deletedAt))',
    )
  })

  it('an empty ledger yields an empty set (default: everything visible)', async () => {
    const ddbMock = mockClient(DynamoDBDocumentClient)
    ddbMock.on(ScanCommand).resolves({ Items: [] })
    const source = createLedgerHiddenTripSource(
      DynamoDBDocumentClient.from(new DynamoDBClient({})),
      'ledger-table',
    )
    await expect(source.load()).resolves.toEqual(new Set())
  })
})

describe('cachedHiddenTripSource', () => {
  it('caches for the TTL and reloads after — same shape as the zone loader', async () => {
    const load = vi.fn().mockResolvedValue(new Set(['test-hidden-1']))
    let t = 0
    const source = cachedHiddenTripSource({ load }, 60_000, () => t)
    await expect(source.load()).resolves.toEqual(new Set(['test-hidden-1']))
    t = 59_999
    await source.load()
    expect(load).toHaveBeenCalledTimes(1)
    t = 60_000
    await source.load()
    expect(load).toHaveBeenCalledTimes(2)
  })
})
