import { execSync } from 'node:child_process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers'
import { CreateTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { createDdbTripTombstoneStore } from '@wos/shared'
import { createLedgerHiddenTripSource } from '../src/hiddenTrips.js'

/**
 * The hidden-trip scan against DynamoDB Local: a mocked client accepts any
 * filter expression without evaluating it.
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

describe.skipIf(!dockerUp)('the hidden set from the ledger (DynamoDB Local)', () => {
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
  }, 480_000)

  afterAll(async () => {
    await container?.stop()
  })

  const put = (Item: Record<string, unknown>) => ddb.send(new PutCommand({ TableName: TABLE, Item }))

  it('holds hidden and deleted trips, and leaves visible trips and other rows out', async () => {
    const tombstones = createDdbTripTombstoneStore(ddb, TABLE)
    await put({ pk: 'TRIP#test-visible', sk: 'STATE', tripId: 'test-visible', name: 'Kept' })
    await put({ pk: 'TRIP#test-public', sk: 'STATE', tripId: 'test-public', visibility: 'public' })
    await put({ pk: 'TRIP#test-hidden', sk: 'STATE', tripId: 'test-hidden', visibility: 'hidden' })
    await put({ pk: 'TRIP#test-deleted', sk: 'STATE', tripId: 'test-deleted', name: 'Gone', visibility: 'public' })
    await tombstones.record('test-deleted', '2026-08-13T15:00:00.000Z')
    // a trip the ledger had not seen when its trip_delete arrived
    await tombstones.record('test-deleted-unseen', '2026-08-13T15:00:00.000Z')
    // a tombstone whose visibility was edited back by hand
    await put({
      pk: 'TRIP#test-deleted-edited',
      sk: 'STATE',
      tripId: 'test-deleted-edited',
      visibility: 'public',
      deletedAt: '2026-08-13T15:00:00.000Z',
    })
    // rows of other kinds that happen to carry the same attributes
    await put({ pk: 'TRIP#test-visible', sk: 'PUBLISH', tripId: 'test-visible', deletedAt: 'x' })
    await put({ pk: 'EV#e1', sk: 'META', tripId: 'test-visible', visibility: 'hidden' })

    const hidden = await createLedgerHiddenTripSource(ddb, TABLE).load()
    expect([...hidden].sort()).toEqual([
      'test-deleted',
      'test-deleted-edited',
      'test-deleted-unseen',
      'test-hidden',
    ])
  })
})
