import { execSync } from 'node:child_process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers'
import { CreateTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import {
  createDdbRevisionStore,
  createDdbTripTombstoneStore,
  envelopeSchema,
  type Envelope,
} from '@wos/shared'
import { hiddenTripsFor } from '../src/hiddenTrips.js'
import { createLedgerScanSource } from '../src/ledgerScan.js'

/**
 * The ledger scan against DynamoDB Local, because DynamoDB evaluates the
 * filter and projection expressions and a mocked client never does. A scan
 * that DynamoDB rejects fails every MCP tool closed. The deletes are written
 * by the store the produce function and the graph-writer use.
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
const uuid = (n: number): string => `0197d2a6-0000-4000-8000-${String(n).padStart(12, '0')}`
const FIX_T = Date.parse('2026-07-10T17:04:00.000Z')

/** An edit or a delete of event `target`, as the produce function records it. */
const revision = (target: number, tripId: string | null, over: Partial<Envelope>): Envelope =>
  envelopeSchema.parse({
    schema: 1,
    eventId: uuid(900),
    type: 'event_delete',
    createdAt: '2026-07-13T09:00:00.000Z',
    tripId,
    ...over,
    meta: { targetEventId: uuid(target), ...over.meta },
  })

describe.skipIf(!dockerUp)('ledger scan (DynamoDB Local)', () => {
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
    // deleted trips, through the tombstone writer the produce function and the graph-writer use
    const tombstones = createDdbTripTombstoneStore(ddb, TABLE)
    await state('test-deleted', { name: 'Gone', visibility: 'visible' })
    await tombstones.record('test-deleted', '2026-08-13T15:00:00.000Z')
    await state('test-deleted-held', { publishWhileLive: false })
    await tombstones.record('test-deleted-held', '2026-08-13T15:00:00.000Z')
    // a trip the ledger had not seen when its trip_delete arrived
    await tombstones.record('test-deleted-unseen', '2026-08-13T15:00:00.000Z')
    // a tombstone whose visibility was edited back by hand
    await state('test-deleted-edited', { visibility: 'visible', deletedAt: '2026-08-13T15:00:00.000Z' })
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
        Item: { pk: 'TRIP#test-open', sk: 'PUBLISH', tripId: 'test-open', deletedAt: 'x' },
      }),
    )
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: { pk: 'EV#e1', sk: 'META', tripId: 'test-ev', visibility: 'hidden', deletedAt: 'x' },
      }),
    )
    const revisions = createDdbRevisionStore(ddb, TABLE)
    // a deleted fix the graph-writer has handled, and a note it has not
    await revisions.record(revision(1, 'test-open', {}))
    await revisions.recordDeletedFix('test-open', uuid(1), FIX_T)
    await revisions.record(revision(2, 'test-open', {}))
    // its time edited, then deleted
    await revisions.record(
      revision(3, 'test-held', { type: 'event_edit', meta: { newCreatedAt: '2026-07-10T18:00:00Z' } }),
    )
    await revisions.record(revision(3, 'test-held', {}))
    // its place cleared, then deleted; DynamoDB stores the cleared place as NULL
    await revisions.record(revision(4, null, { type: 'event_edit', meta: { place: null } }))
    await revisions.record(revision(4, null, {}))
    // a new caption, and no delete
    await revisions.record(revision(5, 'test-open', { type: 'event_edit', text: 'a better caption' }))
  }, 480_000)

  afterAll(async () => {
    await container?.stop()
  })

  it('finds deleted, hidden and held trips, and shows friends the ones that ended or were released', async () => {
    const { trips } = await createLedgerScanSource(ddb, TABLE).load()
    expect(Object.fromEntries([...trips].sort())).toEqual({
      'test-both': 'hidden',
      'test-deleted': 'deleted',
      'test-deleted-edited': 'deleted',
      'test-deleted-held': 'deleted',
      'test-deleted-unseen': 'deleted',
      'test-early': 'held', // its trip_start, which can hold it, is not stored yet
      'test-ended': null,
      'test-held': 'held',
      'test-hidden': 'hidden',
      'test-open': null,
      'test-released': null,
      'test-visible': null,
    })
  })

  it('finds the deleted events of every trip and of none, and no event that was only edited', async () => {
    const { deletedEvents } = await createLedgerScanSource(ddb, TABLE).load()
    expect([...deletedEvents].sort((a, b) => a.eventId.localeCompare(b.eventId))).toEqual([
      { eventId: uuid(1), tripId: 'test-open', fixT: FIX_T },
      { eventId: uuid(2), tripId: 'test-open' },
      { eventId: uuid(3), tripId: 'test-held', createdAt: '2026-07-10T18:00:00.000Z' },
      { eventId: uuid(4), tripId: null, place: null },
    ])
  })

  it('gives the owner the deleted and hidden trips and every other tier the held ones too', async () => {
    const source = createLedgerScanSource(ddb, TABLE)
    expect([...(await hiddenTripsFor('owner', source).load())].sort()).toEqual([
      'test-both',
      'test-deleted',
      'test-deleted-edited',
      'test-deleted-held',
      'test-deleted-unseen',
      'test-hidden',
    ])
    expect([...(await hiddenTripsFor('friend', source).load())].sort()).toEqual([
      'test-both',
      'test-deleted',
      'test-deleted-edited',
      'test-deleted-held',
      'test-deleted-unseen',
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
