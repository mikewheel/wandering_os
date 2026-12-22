import { execSync } from 'node:child_process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers'
import { CreateTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { createLedgerWithheldTripSource, hiddenTripsFor } from '../src/hiddenTrips.js'

/**
 * The withheld-trip scan against DynamoDB Local, because DynamoDB evaluates
 * the filter and projection expressions and a mocked client never does. A
 * scan that DynamoDB rejects fails every MCP tool closed.
 */
const dockerUp = (() => {
  try {
    execSync('docker info', { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

const TABLE = 'wos-ledger'

describe.skipIf(!dockerUp)('withheld-trip scan (DynamoDB Local)', () => {
  let container: StartedTestContainer
  let ddb: DynamoDBDocumentClient

  beforeAll(async () => {
    container = await new GenericContainer('amazon/dynamodb-local:2.5.3')
      .withExposedPorts(8000)
      .withWaitStrategy(Wait.forListeningPorts())
      .start()
    const raw = new DynamoDBClient({
      endpoint: `http://${container.getHost()}:${container.getMappedPort(8000)}`,
      region: 'us-east-1',
      credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    })
    await raw.send(
      new CreateTableCommand({
        TableName: TABLE,
        BillingMode: 'PAY_PER_REQUEST',
        AttributeDefinitions: [
          { AttributeName: 'pk', AttributeType: 'S' },
          { AttributeName: 'sk', AttributeType: 'S' },
        ],
        KeySchema: [
          { AttributeName: 'pk', KeyType: 'HASH' },
          { AttributeName: 'sk', KeyType: 'RANGE' },
        ],
      }),
    )
    ddb = DynamoDBDocumentClient.from(raw)
    const state = (tripId: string, fields: Record<string, unknown>) =>
      ddb.send(
        new PutCommand({
          TableName: TABLE,
          Item: { pk: `TRIP#${tripId}`, sk: 'STATE', tripId, startedAt: '2026-07-10T09:00:00Z', ...fields },
        }),
      )
    await state('test-open', {})
    await state('test-visible', { visibility: 'visible' })
    await state('test-hidden', { visibility: 'hidden' })
    await state('test-held', { publishWhileLive: false })
    await state('test-ended', { publishWhileLive: false, endedAt: '2026-07-12T18:00:00Z' })
    await state('test-released', { publishWhileLive: false, holdReleasedAt: '2026-07-11T08:00:00Z' })
    await state('test-both', { visibility: 'hidden', publishWhileLive: false })
    // the graph-writer's row for fixes that arrived before their trip_start
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: {
          pk: 'TRIP#test-early',
          sk: 'STATE',
          tripId: 'test-early',
          lastEventId: 'e-early-1',
          lastGeoEventId: 'e-early-1',
          lastGeoLat: 40.7,
          lastGeoLon: -74,
          count_Geo: 12,
        },
      }),
    )
    // other rows that carry the same attributes stay out of the scan
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: { pk: 'TRIP#test-held', sk: 'PUBLISH', visibility: 'hidden', publishWhileLive: false },
      }),
    )
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: { pk: 'EV#e1', sk: 'META', tripId: 'test-ev', visibility: 'hidden' },
      }),
    )
  }, 120_000)

  afterAll(async () => {
    await container?.stop()
  })

  it('finds hidden and held trips, and shows friends the ones that ended or were released', async () => {
    const withheld = await createLedgerWithheldTripSource(ddb, TABLE).load()
    expect(Object.fromEntries([...withheld].sort())).toEqual({
      'test-both': 'hidden',
      'test-early': 'held', // its trip_start, which can hold it, is not stored yet
      'test-ended': null,
      'test-held': 'held',
      'test-hidden': 'hidden',
      'test-open': null,
      'test-released': null,
      'test-visible': null,
    })
  })

  it('gives the owner the hidden trips and every other tier the held ones too', async () => {
    const source = createLedgerWithheldTripSource(ddb, TABLE)
    expect([...(await hiddenTripsFor('owner', source).load())].sort()).toEqual([
      'test-both',
      'test-hidden',
    ])
    expect([...(await hiddenTripsFor('friend', source).load())].sort()).toEqual([
      'test-both',
      'test-early',
      'test-held',
      'test-hidden',
    ])
    expect([...((await hiddenTripsFor('friend', source).visible?.()) ?? [])].sort()).toEqual([
      'test-ended',
      'test-open',
      'test-released',
      'test-visible',
    ])
  })
})
