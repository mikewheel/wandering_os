import { execSync } from 'node:child_process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers'
import { CreateTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { ATLAS_MARKER, createDdbMarkerStore } from '../src/markers.js'
import { describeMarkerStore } from './markerContract.js'

/**
 * The marker store against DynamoDB Local, because its rules live in update
 * and condition expressions that a mocked client never evaluates. The table
 * has the ledger's keys and its `gsi1` index (infra/lib/core-stack.ts).
 */
const dockerUp = (() => {
  try {
    execSync('docker info', { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

describe.skipIf(!dockerUp)('marker store (DynamoDB Local)', () => {
  let container: StartedTestContainer
  let raw: DynamoDBClient
  let ddb: DynamoDBDocumentClient
  let tables = 0

  beforeAll(async () => {
    container = await new GenericContainer('amazon/dynamodb-local:2.5.3')
      .withExposedPorts(8000)
      .withWaitStrategy(Wait.forListeningPorts())
      .start()
    raw = new DynamoDBClient({
      endpoint: `http://${container.getHost()}:${container.getMappedPort(8000)}`,
      region: 'us-east-1',
      credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    })
    ddb = DynamoDBDocumentClient.from(raw, { marshallOptions: { removeUndefinedValues: true } })
  }, 120_000)

  afterAll(async () => {
    await container?.stop()
  })

  /** A new, empty ledger table, so each case lists only its own pending rows. */
  const newLedger = async (): Promise<string> => {
    const table = `wos-ledger-${(tables += 1)}`
    await raw.send(
      new CreateTableCommand({
        TableName: table,
        BillingMode: 'PAY_PER_REQUEST',
        AttributeDefinitions: [
          { AttributeName: 'pk', AttributeType: 'S' },
          { AttributeName: 'sk', AttributeType: 'S' },
          { AttributeName: 'gsi1pk', AttributeType: 'S' },
          { AttributeName: 'gsi1sk', AttributeType: 'S' },
        ],
        KeySchema: [
          { AttributeName: 'pk', KeyType: 'HASH' },
          { AttributeName: 'sk', KeyType: 'RANGE' },
        ],
        GlobalSecondaryIndexes: [
          {
            IndexName: 'gsi1',
            KeySchema: [
              { AttributeName: 'gsi1pk', KeyType: 'HASH' },
              { AttributeName: 'gsi1sk', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'ALL' },
          },
        ],
      }),
    )
    return table
  }

  describeMarkerStore('DynamoDB', async () => {
    const table = await newLedger()
    return {
      store: createDdbMarkerStore(ddb, table),
      seed: async (pk, fields) => {
        await ddb.send(new PutCommand({ TableName: table, Item: { pk, sk: 'PUBLISH', ...fields } }))
      },
    }
  })

  it('lists no event row, although event rows use the same index', async () => {
    const table = await newLedger()
    const store = createDdbMarkerStore(ddb, table)
    // an event row as the produce Lambda writes it (services/api/src/ledger.ts)
    await ddb.send(
      new PutCommand({
        TableName: table,
        Item: {
          pk: 'EV#e1',
          sk: 'META',
          tripId: 't1',
          gsi1pk: 'TRIP#t1',
          gsi1sk: '01KX6JD0AB59QZ3C7F8G2H4J6K',
        },
      }),
    )
    await store.markPending({ tripId: 't1' }, '2026-07-02T16:00:00.000Z')
    await store.markPending(ATLAS_MARKER, '2026-07-02T16:00:00.000Z')

    expect(await store.listPending()).toEqual([ATLAS_MARKER, { tripId: 't1' }])
  })
})
