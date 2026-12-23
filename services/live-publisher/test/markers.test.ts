import { createServer, type AddressInfo, type Socket } from 'node:net'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3'
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'
import { ATLAS_MARKER, createDdbMarkerStore, createMemoryMarkerStore } from '../src/markers.js'
import { depsFromEnv } from '../src/handler.js'
import type { LivePublisherDeps } from '../src/live.js'
import { eid, makeEnvelope } from './helpers.js'
import { describeMarkerStore } from './markerContract.js'

const ddbMock = mockClient(DynamoDBDocumentClient)
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))

const conditionFailed = () =>
  new ConditionalCheckFailedException({ message: 'The conditional request failed', $metadata: {} })

beforeEach(() => ddbMock.reset())

describeMarkerStore('in memory', async () => {
  const store = createMemoryMarkerStore()
  return {
    store,
    seed: async (pk, fields) => {
      store.rows.set(pk, structuredClone(fields))
    },
  }
})

describe('DynamoDB marker store: what each function sends', () => {
  const store = createDdbMarkerStore(ddb, 'ledger')
  const TRIP = { tripId: 't1' }

  it('get reads the row consistently and returns it without its keys', async () => {
    ddbMock.on(GetCommand).resolves({
      Item: {
        pk: 'TRIP#t1',
        sk: 'PUBLISH',
        gsi1pk: 'PUBLISH#PENDING',
        gsi1sk: 'TRIP#t1',
        lastPublishedAt: '2026-07-02T16:00:00.000Z',
        headEventId: 'e9',
        pendingSince: '2026-07-02T16:00:30.000Z',
        retryAt: '2026-07-02T16:02:00.000Z',
        rev: 7,
      },
    })
    await expect(store.get(TRIP)).resolves.toEqual({
      lastPublishedAt: '2026-07-02T16:00:00.000Z',
      headEventId: 'e9',
      pendingSince: '2026-07-02T16:00:30.000Z',
      retryAt: '2026-07-02T16:02:00.000Z',
      rev: 7,
    })
    expect(ddbMock.commandCalls(GetCommand)[0]!.args[0].input).toEqual({
      TableName: 'ledger',
      Key: { pk: 'TRIP#t1', sk: 'PUBLISH' },
      ConsistentRead: true,
    })

    ddbMock.on(GetCommand).resolves({})
    await expect(store.get({ tripId: 't2' })).resolves.toBeUndefined()
  })

  it('the homepage marker has its own partition key, outside TRIP#<id>', async () => {
    ddbMock.on(GetCommand).resolves({})
    await store.get(ATLAS_MARKER)
    expect(ddbMock.commandCalls(GetCommand)[0]!.args[0].input.Key).toEqual({
      pk: 'ATLAS',
      sk: 'PUBLISH',
    })
  })

  it('markPending sets the mark and its index keys in one unconditional update', async () => {
    ddbMock.on(UpdateCommand).resolves({})
    await store.markPending(TRIP, '2026-07-02T16:00:30.000Z')
    await store.markPending(ATLAS_MARKER, '2026-07-02T16:00:40.000Z', {
      endedAt: '2026-07-02T15:59:00.000Z',
    })

    const [trip, atlas] = ddbMock.commandCalls(UpdateCommand).map((call) => call.args[0].input)
    expect(trip).toEqual({
      TableName: 'ledger',
      Key: { pk: 'TRIP#t1', sk: 'PUBLISH' },
      UpdateExpression:
        'SET pendingSince = if_not_exists(pendingSince, :at), gsi1pk = :pending, gsi1sk = :pk ADD rev :one',
      ExpressionAttributeValues: {
        ':at': '2026-07-02T16:00:30.000Z',
        ':pending': 'PUBLISH#PENDING',
        ':pk': 'TRIP#t1',
        ':one': 1,
      },
    })
    expect(atlas).toEqual({
      TableName: 'ledger',
      Key: { pk: 'ATLAS', sk: 'PUBLISH' },
      UpdateExpression:
        'SET pendingSince = if_not_exists(pendingSince, :at), gsi1pk = :pending, gsi1sk = :pk, endedAt = :endedAt ADD rev :one',
      ExpressionAttributeValues: {
        ':at': '2026-07-02T16:00:40.000Z',
        ':pending': 'PUBLISH#PENDING',
        ':pk': 'ATLAS',
        ':one': 1,
        ':endedAt': '2026-07-02T15:59:00.000Z',
      },
    })
  })

  it('markPending that gives up a claim removes retryAt in the same update', async () => {
    ddbMock.on(UpdateCommand).resolves({})
    await store.markPending(TRIP, '2026-07-02T16:00:30.000Z', {
      endedAt: '2026-07-02T15:59:00.000Z',
      releaseClaim: true,
    })

    expect(ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input).toEqual({
      TableName: 'ledger',
      Key: { pk: 'TRIP#t1', sk: 'PUBLISH' },
      UpdateExpression:
        'SET pendingSince = if_not_exists(pendingSince, :at), gsi1pk = :pending, gsi1sk = :pk, endedAt = :endedAt REMOVE retryAt ADD rev :one',
      ExpressionAttributeValues: {
        ':at': '2026-07-02T16:00:30.000Z',
        ':pending': 'PUBLISH#PENDING',
        ':pk': 'TRIP#t1',
        ':one': 1,
        ':endedAt': '2026-07-02T15:59:00.000Z',
      },
    })
  })

  it('markPending that notes a page from the archive sets the field in the same update', async () => {
    ddbMock.on(UpdateCommand).resolves({})
    await store.markPending(ATLAS_MARKER, '2026-07-02T16:00:30.000Z', { fromArchive: true })

    expect(ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input).toEqual({
      TableName: 'ledger',
      Key: { pk: 'ATLAS', sk: 'PUBLISH' },
      UpdateExpression:
        'SET pendingSince = if_not_exists(pendingSince, :at), gsi1pk = :pending, gsi1sk = :pk, fromArchive = :fromArchive ADD rev :one',
      ExpressionAttributeValues: {
        ':at': '2026-07-02T16:00:30.000Z',
        ':pending': 'PUBLISH#PENDING',
        ':pk': 'ATLAS',
        ':one': 1,
        ':fromArchive': true,
      },
    })
  })

  it('putIfUnchanged puts the whole row, one rev on, if rev is still the one read', async () => {
    ddbMock.on(PutCommand).resolves({})
    await expect(
      store.putIfUnchanged(
        TRIP,
        {
          lastPublishedAt: '2026-07-02T16:01:00.000Z',
          headEventId: 'e9',
          // fields of a marker as read; the row must not keep them
          ...{ pendingSince: 'x', retryAt: 'y', rev: 99, gsi1pk: 'PUBLISH#PENDING' },
        },
        4,
      ),
    ).resolves.toBe(true)

    expect(ddbMock.commandCalls(PutCommand)[0]!.args[0].input).toEqual({
      TableName: 'ledger',
      Item: {
        pk: 'TRIP#t1',
        sk: 'PUBLISH',
        lastPublishedAt: '2026-07-02T16:01:00.000Z',
        headEventId: 'e9',
        rev: 5,
      },
      ConditionExpression: 'rev = :readRev',
      ExpressionAttributeValues: { ':readRev': 4 },
    })
  })

  it('putIfUnchanged of a page that is still behind puts the mark and its index keys in the same write', async () => {
    ddbMock.on(PutCommand).resolves({})
    const state = { lastPublishedAt: '2026-07-02T16:01:00.000Z' }
    await store.putIfUnchanged(TRIP, state, 4, {
      pendingSince: '2026-07-02T16:00:30.000Z',
      retryAt: '2026-07-02T16:06:00.000Z',
      // other fields of a marker as read; the row must not keep them
      ...{ rev: 99, headEventId: 'e8' },
    })
    await store.putIfUnchanged(ATLAS_MARKER, state, 4, { pendingSince: '2026-07-02T16:00:30.000Z' })

    const [trip, atlas] = ddbMock.commandCalls(PutCommand).map((call) => call.args[0].input)
    expect(trip).toEqual({
      TableName: 'ledger',
      Item: {
        pk: 'TRIP#t1',
        sk: 'PUBLISH',
        lastPublishedAt: '2026-07-02T16:01:00.000Z',
        pendingSince: '2026-07-02T16:00:30.000Z',
        retryAt: '2026-07-02T16:06:00.000Z',
        gsi1pk: 'PUBLISH#PENDING',
        gsi1sk: 'TRIP#t1',
        rev: 5,
      },
      ConditionExpression: 'rev = :readRev',
      ExpressionAttributeValues: { ':readRev': 4 },
    })
    expect(atlas!.Item).toStrictEqual({
      pk: 'ATLAS',
      sk: 'PUBLISH',
      lastPublishedAt: '2026-07-02T16:01:00.000Z',
      pendingSince: '2026-07-02T16:00:30.000Z',
      gsi1pk: 'PUBLISH#PENDING',
      gsi1sk: 'ATLAS',
      rev: 5,
    })
  })

  it('putIfUnchanged on a row without rev requires that it still has none', async () => {
    ddbMock.on(PutCommand).resolves({})
    await store.putIfUnchanged(ATLAS_MARKER, { lastPublishedAt: '2026-07-02T16:01:00.000Z' }, 0)
    expect(ddbMock.commandCalls(PutCommand)[0]!.args[0].input).toEqual({
      TableName: 'ledger',
      Item: { pk: 'ATLAS', sk: 'PUBLISH', lastPublishedAt: '2026-07-02T16:01:00.000Z', rev: 1 },
      ConditionExpression: 'attribute_not_exists(rev)',
    })
  })

  it('putIfUnchanged answers false when the condition fails, and throws any other error', async () => {
    ddbMock.on(PutCommand).rejectsOnce(conditionFailed()).rejects(new Error('throttled'))
    await expect(store.putIfUnchanged(TRIP, { lastPublishedAt: 'x' }, 4)).resolves.toBe(false)
    await expect(store.putIfUnchanged(TRIP, { lastPublishedAt: 'x' }, 4)).rejects.toThrow('throttled')
  })

  it('claimFlush sets retryAt under the same condition and returns the new rev', async () => {
    ddbMock.on(UpdateCommand).resolves({})
    await expect(store.claimFlush(TRIP, '2026-07-02T16:02:00.000Z', 4)).resolves.toBe(5)
    expect(ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input).toEqual({
      TableName: 'ledger',
      Key: { pk: 'TRIP#t1', sk: 'PUBLISH' },
      UpdateExpression: 'SET retryAt = :retryAt ADD rev :one',
      ConditionExpression: 'rev = :readRev',
      ExpressionAttributeValues: {
        ':retryAt': '2026-07-02T16:02:00.000Z',
        ':one': 1,
        ':readRev': 4,
      },
    })
  })

  it('claimFlush answers false when the condition fails, and throws any other error', async () => {
    ddbMock.on(UpdateCommand).rejectsOnce(conditionFailed()).rejects(new Error('throttled'))
    await expect(store.claimFlush(TRIP, '2026-07-02T16:02:00.000Z', 4)).resolves.toBe(false)
    await expect(store.claimFlush(TRIP, '2026-07-02T16:02:00.000Z', 4)).rejects.toThrow('throttled')
  })

  const stats = {
    schema: 'live_stats.v1' as const,
    tripId: 't1',
    windowEnd: '2026-07-02T16:01:00.000Z',
    km: 3.2,
  }

  it('mergeStats stores the record and raises rev, if the stored window is older', async () => {
    ddbMock.on(UpdateCommand).resolves({})
    await store.mergeStats('t1', stats)
    expect(ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input).toEqual({
      TableName: 'ledger',
      Key: { pk: 'TRIP#t1', sk: 'PUBLISH' },
      UpdateExpression: 'SET stats = :stats ADD rev :one',
      ConditionExpression: 'attribute_not_exists(stats) OR stats.windowEnd < :windowEnd',
      ExpressionAttributeValues: {
        ':stats': stats,
        ':windowEnd': '2026-07-02T16:01:00.000Z',
        ':one': 1,
      },
    })
  })

  it('mergeStats leaves a newer stored window alone, and throws any other error', async () => {
    ddbMock.on(UpdateCommand).rejectsOnce(conditionFailed()).rejects(new Error('throttled'))
    await expect(store.mergeStats('t1', stats)).resolves.toBeUndefined()
    await expect(store.mergeStats('t1', stats)).rejects.toThrow('throttled')
  })

  it('listPending queries the pending partition of gsi1, page by page, without a scan', async () => {
    ddbMock
      .on(QueryCommand)
      .resolvesOnce({
        Items: [{ pk: 'ATLAS' }, { pk: 'TRIP#t1' }],
        LastEvaluatedKey: { pk: 'TRIP#t1', sk: 'PUBLISH' },
      })
      .resolvesOnce({ Items: [{ pk: 'TRIP#t2' }, { pk: 'EV#stray-row' }] })

    await expect(store.listPending()).resolves.toEqual([
      ATLAS_MARKER,
      { tripId: 't1' },
      { tripId: 't2' },
    ])

    const queries = ddbMock.commandCalls(QueryCommand).map((call) => call.args[0].input)
    expect(queries).toEqual([
      {
        TableName: 'ledger',
        IndexName: 'gsi1',
        KeyConditionExpression: 'gsi1pk = :pending',
        ExpressionAttributeValues: { ':pending': 'PUBLISH#PENDING' },
        ProjectionExpression: 'pk',
      },
      {
        TableName: 'ledger',
        IndexName: 'gsi1',
        KeyConditionExpression: 'gsi1pk = :pending',
        ExpressionAttributeValues: { ':pending': 'PUBLISH#PENDING' },
        ProjectionExpression: 'pk',
        ExclusiveStartKey: { pk: 'TRIP#t1', sk: 'PUBLISH' },
      },
    ])
    expect(ddbMock.commandCalls(ScanCommand)).toHaveLength(0)
  })
})

describe('live-publisher λ wiring (PRD §9.3)', () => {
  const base = {
    WOS_WEB_BUCKET: 'web',
    WOS_ASSETS_BUCKET: 'assets',
    WOS_ZONES_TABLE: 'zones',
    WOS_LEDGER_TABLE: 'ledger',
    WOS_DISTRIBUTION_ID: 'E123',
  }

  it('refuses to build without the privacy/debounce-critical env', () => {
    expect(() => depsFromEnv({})).toThrow('WOS_WEB_BUCKET')
    expect(() => depsFromEnv({ WOS_WEB_BUCKET: 'w' })).toThrow('WOS_ASSETS_BUCKET')
    expect(() => depsFromEnv({ WOS_WEB_BUCKET: 'w', WOS_ASSETS_BUCKET: 'a' })).toThrow(
      'WOS_ZONES_TABLE',
    )
    expect(() =>
      depsFromEnv({ WOS_WEB_BUCKET: 'w', WOS_ASSETS_BUCKET: 'a', WOS_ZONES_TABLE: 'z' }),
    ).toThrow('WOS_LEDGER_TABLE')
    expect(() => depsFromEnv({ ...base, WOS_DISTRIBUTION_ID: undefined })).toThrow(
      'WOS_DISTRIBUTION_ID',
    )
    expect(() => depsFromEnv(base)).toThrow('WOS_ARCHIVE_BUCKET')
  })

  it('builds with archive fallback and reads the debounce lever from env', () => {
    const deps = depsFromEnv({
      ...base,
      WOS_ARCHIVE_BUCKET: 'archive',
      WOS_GRAPH_URI: 'bolt://localhost:7687',
      WOS_DEBOUNCE_SEC: '300',
    })
    expect(deps.debounceSec).toBe(300)
    expect(deps.publish.source).toBeDefined()
    expect(deps.afterOutage).toBeDefined()
    expect(deps.publish.withheldReason).toBeDefined()
    expect(deps.tripStarted).toBeDefined()
    expect(deps.markers).toBeDefined()
  })

  describe('with one note of a trip in the archive', () => {
    const s3Mock = mockClient(S3Client)
    const note = makeEnvelope({ eventId: eid(1), tripId: 't1', text: 'from the archive' })
    beforeEach(() => {
      s3Mock.reset()
      s3Mock
        .on(ListObjectsV2Command)
        .resolves({ Contents: [{ Key: `events/2026/07/02/${note.eventId}/event.json` }] })
      s3Mock.on(GetObjectCommand).resolves({
        Body: { transformToString: async () => JSON.stringify(note) } as never,
      })
    })
    afterAll(() => s3Mock.restore())

    /** Loads the strays and the trip through the wired sources. */
    const load = ({ strays, publish: { source } }: LivePublisherDeps, sources = { strays, source }) =>
      Promise.all([sources.strays.loadStrays(), sources.source.load('t1')])

    it('waits five seconds for a graph that does not answer, then reads the archive as the fallback', async () => {
      const sockets: Socket[] = []
      const silent = createServer((socket) => void sockets.push(socket.on('error', () => {})))
      await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        const deps = depsFromEnv({
          ...base,
          WOS_ARCHIVE_BUCKET: 'archive',
          WOS_GRAPH_URI: `bolt://127.0.0.1:${(silent.address() as AddressInfo).port}`,
        })
        const loaded = vi.fn()
        void Promise.all([load(deps), load(deps, deps.afterOutage)]).then(loaded, loaded)
        await vi.advanceTimersByTimeAsync(4_900)
        expect(loaded).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(200)
        const fallback = [
          { strays: [], fromFallback: true },
          { events: [{ text: 'from the archive' }], fromFallback: true },
        ]
        expect(loaded.mock.lastCall?.[0]).toMatchObject([fallback, fallback])
      } finally {
        vi.useRealTimers()
        for (const socket of sockets) socket.destroy()
        silent.close()
      }
    })

    it('reads the archive as the only source when no graph is configured', async () => {
      const deps = depsFromEnv({ ...base, WOS_ARCHIVE_BUCKET: 'archive' })
      const [strays, trip] = await load(deps)
      expect(strays).toEqual({ strays: [] })
      expect(trip).toMatchObject({ events: [{ text: 'from the archive' }] })
      expect(trip).not.toHaveProperty('fromFallback')
      expect(deps).not.toHaveProperty('afterOutage')
    })
  })
})
