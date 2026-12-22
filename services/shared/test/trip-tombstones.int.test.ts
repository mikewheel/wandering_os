import { execSync } from 'node:child_process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers'
import { CreateTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb'
import { createDdbTripTombstoneStore, type TripTombstoneStore } from '../src/index.js'

/**
 * The tombstone store against DynamoDB Local: `if_not_exists` is an update
 * expression, which a mocked client accepts without evaluating.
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

describe.skipIf(!dockerUp)('trip tombstones (DynamoDB Local)', () => {
  let container: StartedTestContainer
  let ddb: DynamoDBDocumentClient
  let store: TripTombstoneStore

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
    store = createDdbTripTombstoneStore(ddb, TABLE)
  }, 480_000)

  afterAll(async () => {
    await container?.stop()
  })

  const row = async (tripId: string) =>
    (await ddb.send(new GetCommand({ TableName: TABLE, Key: { pk: `TRIP#${tripId}`, sk: 'STATE' } }))).Item

  it('keeps the first time of the delete and leaves the rest of the row alone', async () => {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: { pk: 'TRIP#t-known', sk: 'STATE', tripId: 't-known', name: 'Maine', visibility: 'visible', lastEventId: 'e' },
      }),
    )
    await store.record('t-known', '2026-07-03T09:00:00.000Z')
    await store.record('t-known', '2026-07-04T09:00:00.000Z')
    expect(await row('t-known')).toEqual({
      pk: 'TRIP#t-known',
      sk: 'STATE',
      tripId: 't-known',
      name: 'Maine',
      visibility: 'hidden',
      lastEventId: 'e',
      deletedAt: '2026-07-03T09:00:00.000Z',
    })
    expect(await store.isDeleted('t-known')).toBe(true)
  })

  it('creates the row of a trip the ledger has not seen', async () => {
    expect(await store.isDeleted('t-unseen')).toBe(false)
    await store.record('t-unseen', '2026-07-03T09:00:00.000Z')
    expect(await row('t-unseen')).toEqual({
      pk: 'TRIP#t-unseen',
      sk: 'STATE',
      tripId: 't-unseen',
      visibility: 'hidden',
      deletedAt: '2026-07-03T09:00:00.000Z',
    })
    expect(await store.isDeleted('t-unseen')).toBe(true)
  })
})
