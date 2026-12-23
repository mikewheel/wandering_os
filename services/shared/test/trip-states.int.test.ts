import { execSync } from 'node:child_process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers'
import { CreateTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, PutCommand, ScanCommand } from '@aws-sdk/lib-dynamodb'
import { createDdbTripTombstoneStore, readTripStates } from '../src/index.js'

/**
 * The STATE reader against DynamoDB Local, because DynamoDB evaluates the
 * filter and the projection, where `name` and `status` are reserved words,
 * and a mocked client never does. The ledger here is over 1 MB, so the scan
 * takes more than one page.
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
const started = '2026-07-10T09:00:00.000Z'

describe.skipIf(!dockerUp)('readTripStates (DynamoDB Local)', () => {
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
    const put = (Item: Record<string, unknown>) => ddb.send(new PutCommand({ TableName: TABLE, Item }))
    // STATE rows as the produce function and the graph-writer leave them
    await put({
      pk: 'TRIP#test-open',
      sk: 'STATE',
      tripId: 'test-open',
      name: 'Open',
      status: 'archived',
      startedAt: started,
      endedAt: '2026-07-12T18:00:00.000Z',
      tz: -420,
      summary: 'A summary',
      lastEventId: 'e-open-9',
      count_Geo: 120,
    })
    await put({ pk: 'TRIP#test-hidden', sk: 'STATE', tripId: 'test-hidden', name: 'Hidden', status: 'live', startedAt: started, visibility: 'hidden', hiddenAt: started })
    await put({ pk: 'TRIP#test-held', sk: 'STATE', tripId: 'test-held', name: 'Held', status: 'live', startedAt: started, publishWhileLive: false })
    await put({ pk: 'TRIP#test-released', sk: 'STATE', tripId: 'test-released', name: 'Released', status: 'live', startedAt: started, publishWhileLive: false, holdReleasedAt: '2026-07-11T08:00:00.000Z' })
    // fixes that arrived before their trip_start
    await put({ pk: 'TRIP#test-early', sk: 'STATE', tripId: 'test-early', lastEventId: 'e-early-1', count_Geo: 12 })
    // a deleted trip, through the tombstone writer
    await put({ pk: 'TRIP#test-deleted', sk: 'STATE', tripId: 'test-deleted', name: 'Gone', status: 'archived', startedAt: started })
    await createDdbTripTombstoneStore(ddb, TABLE).record('test-deleted', '2026-08-13T15:00:00.000Z')
    // other rows that carry the same attributes stay out
    await put({ pk: 'TRIP#test-held', sk: 'PUBLISH', tripId: 'test-held', status: 'live', visibility: 'hidden' })
    await put({ pk: 'ACTIVE', sk: 'TRIP', tripId: 'test-held', since: started })
    await put({ pk: 'REV#test-open', sk: 'e-open-3', deletedAt: started })
    // events, about 1.2 MB of them, so the scan reads more than one page
    const pad = 'x'.repeat(40_000)
    for (let i = 0; i < 30; i += 1) {
      await put({ pk: `EV#e-${i}`, sk: 'META', tripId: 'test-open', status: 'produced', name: 'event', pad })
    }
  }, 480_000)

  afterAll(async () => {
    await container?.stop()
  })

  it('reads a ledger of more than one page', async () => {
    const first = await ddb.send(new ScanCommand({ TableName: TABLE }))
    expect(first.LastEvaluatedKey).toBeDefined()
  })

  it('returns every STATE row with the projected fields only', async () => {
    const rows = await readTripStates(ddb, TABLE)
    expect([...rows].sort((a, b) => a.tripId.localeCompare(b.tripId))).toEqual([
      {
        tripId: 'test-deleted',
        name: 'Gone',
        status: 'archived',
        startedAt: started,
        visibility: 'hidden',
        deletedAt: '2026-08-13T15:00:00.000Z',
      },
      { tripId: 'test-early' },
      { tripId: 'test-held', name: 'Held', status: 'live', startedAt: started, publishWhileLive: false },
      { tripId: 'test-hidden', name: 'Hidden', status: 'live', startedAt: started, visibility: 'hidden' },
      {
        tripId: 'test-open',
        name: 'Open',
        status: 'archived',
        startedAt: started,
        endedAt: '2026-07-12T18:00:00.000Z',
      },
      {
        tripId: 'test-released',
        name: 'Released',
        status: 'live',
        startedAt: started,
        publishWhileLive: false,
        holdReleasedAt: '2026-07-11T08:00:00.000Z',
      },
    ])
  })
})
