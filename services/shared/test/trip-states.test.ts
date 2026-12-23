import { beforeEach, describe, expect, it } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, ScanCommand } from '@aws-sdk/lib-dynamodb'
import {
  readTripsAndDeletes,
  readTripStates,
  TRIP_STATE_FIELDS,
  TRIP_VISIBILITY_FIELDS,
} from '../src/index.js'
import { DELETED_EVENT_FIELDS } from '../src/revisions.js'

const ddb = mockClient(DynamoDBDocumentClient)
const client = DynamoDBDocumentClient.from(new DynamoDBClient({}))

const started = { startedAt: '2026-07-02T15:05:00.000Z' }

beforeEach(() => ddb.reset())

describe('readTripStates', () => {
  it('reads every STATE row across pages, continuing from where each page stopped', async () => {
    ddb
      .on(ScanCommand)
      .resolvesOnce({
        Items: [{ tripId: 'trip-1', name: 'One', status: 'archived', ...started }],
        LastEvaluatedKey: { pk: 'TRIP#trip-1', sk: 'STATE' },
      })
      .resolvesOnce({
        Items: [{ tripId: 'trip-2', visibility: 'hidden', ...started }],
        LastEvaluatedKey: { pk: 'TRIP#trip-2', sk: 'STATE' },
      })
      .resolvesOnce({ Items: [{ tripId: 'trip-3', publishWhileLive: false, ...started }] })

    await expect(readTripStates(client, 'ledger')).resolves.toEqual([
      { tripId: 'trip-1', name: 'One', status: 'archived', ...started },
      { tripId: 'trip-2', visibility: 'hidden', ...started },
      { tripId: 'trip-3', publishWhileLive: false, ...started },
    ])

    const calls = ddb.commandCalls(ScanCommand).map((call) => call.args[0].input)
    expect(calls).toHaveLength(3)
    expect(calls.map((input) => input.ExclusiveStartKey)).toEqual([
      undefined,
      { pk: 'TRIP#trip-1', sk: 'STATE' },
      { pk: 'TRIP#trip-2', sk: 'STATE' },
    ])
  })

  it('projects the id, name and status, and every field the visibility rule reads', () => {
    expect(TRIP_STATE_FIELDS).toEqual(['tripId', 'name', 'status', ...TRIP_VISIBILITY_FIELDS])
  })

  it('leaves out a row without a trip id', async () => {
    ddb.on(ScanCommand).resolves({
      Items: [{ count_Geo: 3 }, { tripId: 7, ...started }, { tripId: 'trip-1', ...started }],
    })
    await expect(readTripStates(client, 'ledger')).resolves.toEqual([{ tripId: 'trip-1', ...started }])
  })

  it('gives an empty list for a ledger without trips', async () => {
    ddb.on(ScanCommand).resolves({})
    await expect(readTripStates(client, 'ledger')).resolves.toEqual([])
  })

  it('surfaces a failing scan', async () => {
    ddb.on(ScanCommand).rejects(new Error('throttled'))
    await expect(readTripStates(client, 'ledger')).rejects.toThrow('throttled')
  })
})

describe('readTripsAndDeletes', () => {
  const EVENT = '0197d2a6-0000-4000-8000-000000000001'

  it('returns the STATE rows and the deleted events of one scan, across pages', async () => {
    const deletedAt = '2026-07-06T10:00:00.000Z'
    ddb
      .on(ScanCommand)
      .resolvesOnce({
        Items: [
          { pk: 'REV#trip-1', sk: EVENT, deletedAt, fixT: 5 },
          { pk: 'TRIP#trip-1', sk: 'STATE', tripId: 'trip-1', ...started },
        ],
        LastEvaluatedKey: { pk: 'TRIP#trip-1', sk: 'STATE' },
      })
      .resolvesOnce({
        Items: [
          { pk: 'TRIP#junk', sk: 'STATE', visibility: 'hidden' },
          { pk: 'REV#UNTRIPPED', sk: EVENT, deletedAt },
          { pk: 'TRIP#trip-2', sk: 'STATE', tripId: 'trip-2', deletedAt, visibility: 'hidden' },
        ],
      })

    await expect(readTripsAndDeletes(client, 'ledger')).resolves.toEqual({
      trips: [
        { tripId: 'trip-1', ...started },
        { tripId: 'trip-2', deletedAt, visibility: 'hidden' },
      ],
      deletedEvents: [
        { eventId: EVENT, tripId: 'trip-1', fixT: 5 },
        { eventId: EVENT, tripId: null },
      ],
    })
    expect(ddb.commandCalls(ScanCommand).map((call) => call.args[0].input.ExclusiveStartKey)).toEqual([
      undefined,
      { pk: 'TRIP#trip-1', sk: 'STATE' },
    ])
  })

  it('asks for the STATE rows and the deletes, with the fields read from each', async () => {
    ddb.on(ScanCommand).resolves({ Items: [] })
    await expect(readTripsAndDeletes(client, 'ledger')).resolves.toEqual({ trips: [], deletedEvents: [] })

    const input = ddb.commandCalls(ScanCommand)[0]!.args[0].input
    expect(input.TableName).toBe('ledger')
    // never an EV# row, and no revision row that holds edits only
    expect(input.FilterExpression).toBe(
      '(begins_with(pk, :trip) AND sk = :state) OR (begins_with(pk, :revision) AND attribute_exists(deletedAt))',
    )
    expect(input.ExpressionAttributeValues).toEqual({ ':trip': 'TRIP#', ':state': 'STATE', ':revision': 'REV#' })
    // `name` and `status` are DynamoDB reserved words, so every field goes through a placeholder
    const names = input.ProjectionExpression!.split(', ')
    expect(names.every((name) => name.startsWith('#'))).toBe(true)
    const projected = names.map((name) => input.ExpressionAttributeNames![name])
    // DynamoDB refuses a projection that names an attribute twice
    expect(new Set(projected).size).toBe(projected.length)
    expect(new Set(projected)).toEqual(new Set([...TRIP_STATE_FIELDS, ...DELETED_EVENT_FIELDS]))
  })
})
