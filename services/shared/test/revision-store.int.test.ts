import { execSync } from 'node:child_process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers'
import { CreateTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { createDdbRevisionStore, envelopeSchema, type Envelope, type RevisionStore } from '../src/index.js'

/**
 * The revision store against DynamoDB Local: its rules are update expressions,
 * which a mocked client accepts without evaluating.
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
const FIX_T = Date.parse('2026-07-02T17:04:00.000Z')

const del = (n: number, target: string, tripId: string | null): Envelope =>
  envelopeSchema.parse({
    schema: 1,
    eventId: uuid(n),
    type: 'event_delete',
    createdAt: '2026-07-03T09:00:00.000Z',
    tripId,
    meta: { targetEventId: target },
  })

const edit = (
  n: number,
  target: string,
  createdAt: string,
  text: string | null,
  meta: Envelope['meta'],
): Envelope =>
  envelopeSchema.parse({
    schema: 1,
    eventId: uuid(n),
    type: 'event_edit',
    createdAt,
    tripId: 't-fields',
    text,
    meta: { targetEventId: target, ...meta },
  })

describe.skipIf(!dockerUp)('revision store (DynamoDB Local)', () => {
  let container: StartedTestContainer
  let store: RevisionStore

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
    store = createDdbRevisionStore(DynamoDBDocumentClient.from(raw), TABLE)
  }, 480_000)

  afterAll(async () => {
    await container?.stop()
  })

  it('keeps the first capture time of a deleted fix', async () => {
    await store.record(del(1, uuid(10), 't-fix'))
    await store.recordDeletedFix('t-fix', uuid(10).toUpperCase(), FIX_T)
    await store.recordDeletedFix('t-fix', uuid(10), FIX_T + 60_000)
    expect(await store.get('t-fix', uuid(10))).toEqual({ deleted: true, fixT: FIX_T })
    expect([...(await store.list('t-fix'))]).toEqual([[uuid(10), { deleted: true, fixT: FIX_T }]])
  })

  it('keeps the time when the delete is recorded again, as a replay does', async () => {
    await store.record(del(2, uuid(11), 't-again'))
    await store.recordDeletedFix('t-again', uuid(11), FIX_T)
    await store.record(del(2, uuid(11), 't-again'))
    expect(await store.get('t-again', uuid(11))).toEqual({ deleted: true, fixT: FIX_T })
  })

  it('keeps what the first delete says of the capture, a missing place included', async () => {
    const deleted = async (tripId: string, ...captures: Parameters<RevisionStore['record']>[1][]) => {
      for (const capture of captures) await store.record(del(4, uuid(13), tripId), capture)
      return store.get(tripId, uuid(13))
    }
    const located = { t: FIX_T, located: true }
    const unlocated = { t: FIX_T, located: false }
    expect(await deleted('t-located', located, undefined)).toEqual({ deleted: true, fixT: FIX_T })
    // the attribute exists although its value is null
    expect(await deleted('t-unlocated', undefined, unlocated, located)).toEqual({ deleted: true, fixT: null })
    await store.recordDeletedFix('t-unlocated', uuid(13), FIX_T)
    expect(await store.get('t-unlocated', uuid(13))).toEqual({ deleted: true, fixT: null })
    // an EV# row from before the API kept whether an event came with coordinates
    expect(await deleted('t-older', { t: FIX_T })).toEqual({ deleted: true, captureT: FIX_T })
    await store.recordDeletedFix('t-older', uuid(13), null)
    expect(await store.get('t-older', uuid(13))).toEqual({ deleted: true, captureT: FIX_T, fixT: null })
  })

  it('files an untripped fix under REV#UNTRIPPED, apart from every trip', async () => {
    await store.record(del(3, uuid(12), null))
    await store.recordDeletedFix(null, uuid(12), FIX_T)
    expect(await store.get(null, uuid(12))).toEqual({ deleted: true, fixT: FIX_T })
    expect(await store.get('t-fix', uuid(12))).toBeUndefined()
    expect((await store.list('t-fix')).has(uuid(12))).toBe(false)
  })

  it('keeps the newest text, time and place of an event, each by its own stamp', async () => {
    const target = uuid(20)
    await store.record(
      edit(21, target, '2026-07-03T10:00:00.000Z', null, {
        newCreatedAt: '2026-07-02T08:00:00.000Z',
        place: { lat: 37.8, lon: -122.4 },
      }),
    )
    await store.record(
      edit(22, target, '2026-07-03T09:00:00.000Z', 'older', {
        newCreatedAt: '2026-07-02T07:00:00.000Z',
      }),
    )
    expect(await store.get('t-fields', target)).toEqual({
      deleted: false,
      text: 'older',
      createdAt: '2026-07-02T08:00:00.000Z',
      place: { lat: 37.8, lon: -122.4 },
    })
    await store.record(edit(23, target, '2026-07-03T11:00:00.000Z', null, { place: null }))
    await store.record(
      edit(21, target, '2026-07-03T10:00:00.000Z', null, { place: { lat: 1, lon: 2 } }),
    )
    expect(await store.get('t-fields', target)).toEqual({
      deleted: false,
      text: 'older',
      createdAt: '2026-07-02T08:00:00.000Z',
      place: null,
    })
  })
})
