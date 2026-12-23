import { createServer, type AddressInfo, type Socket } from 'node:net'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  createDdbTripStartedLoader,
  createDdbVisibilityLoader,
  createDdbZoneLoader,
  createS3ArchiveReader,
  createS3WebWriter,
} from '../src/aws.js'
import { portsFromEnv, handler } from '../src/handler.js'
import { eid, makeEnvelope } from './helpers.js'

const s3Mock = mockClient(S3Client)
const ddbMock = mockClient(DynamoDBDocumentClient)
const s3 = new S3Client({})
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))

beforeEach(() => {
  s3Mock.reset()
  ddbMock.reset()
})

describe('AWS adapters', () => {
  it('zone loader reads the OWNER/ZONES item and validates it', async () => {
    const zone = {
      id: 'z1', name: 'home', center: { lat: 37.75, lon: -122.42 }, radiusM: 400, kind: 'home',
    }
    ddbMock.on(GetCommand).resolves({ Item: { pk: 'OWNER', sk: 'ZONES', zones: [zone] } })
    const load = createDdbZoneLoader(ddb, 'zones-table')
    await expect(load()).resolves.toEqual([zone])

    ddbMock.on(GetCommand).resolves({}) // no zones configured yet
    await expect(load()).resolves.toEqual([])
  })

  it.each([
    ['a hidden trip', 'hidden', { visibility: 'hidden' }],
    ['a held trip', 'held', { publishWhileLive: false }],
    ['a held trip that has ended', null, { publishWhileLive: false, endedAt: '2026-07-08T16:00:00Z' }],
    ['a released trip', null, { publishWhileLive: false, holdReleasedAt: '2026-07-05T00:00:00Z' }],
    ['a trip both held and hidden', 'hidden', { visibility: 'hidden', publishWhileLive: false }],
    ['a row without either field', null, {}],
    ['a deleted trip', 'deleted', { visibility: 'hidden', deletedAt: '2026-08-13T15:00:00Z' }],
    ['a deleted trip with no visibility', 'deleted', { deletedAt: '2026-08-13T15:00:00Z' }],
    [
      'a deleted trip set visible by hand',
      'deleted',
      { visibility: 'visible', deletedAt: '2026-08-13T15:00:00Z' },
    ],
    [
      'a deleted trip that was held',
      'deleted',
      { visibility: 'hidden', publishWhileLive: false, deletedAt: '2026-08-13T15:00:00Z' },
    ],
  ])('visibility loader: %s → %s', async (_, reason, fields) => {
    ddbMock.on(GetCommand).resolves({ Item: { pk: 'TRIP#t1', sk: 'STATE', ...fields } })
    await expect(createDdbVisibilityLoader(ddb, 'ledger')('t1')).resolves.toBe(reason)
  })

  it('visibility loader: no STATE row at all → visible', async () => {
    ddbMock.on(GetCommand).resolves({})
    await expect(createDdbVisibilityLoader(ddb, 'ledger')('t3')).resolves.toBeNull()
  })

  it('visibility loader: reads consistently, so trip_start and trip_end batches see their own writes', async () => {
    ddbMock.on(GetCommand).resolves({})
    await createDdbVisibilityLoader(ddb, 'ledger')('t1')
    expect(ddbMock.commandCalls(GetCommand)[0]!.args[0].input).toEqual({
      TableName: 'ledger',
      Key: { pk: 'TRIP#t1', sk: 'STATE' },
      ConsistentRead: true,
    })
  })

  it('visibility loader: a missing ledger table means visible (sibling PR not landed)', async () => {
    ddbMock.on(GetCommand).rejects(
      Object.assign(new Error('Requested resource not found'), {
        name: 'ResourceNotFoundException',
      }),
    )
    const withheld = createDdbVisibilityLoader(ddb, 'ledger')
    await expect(withheld('t1')).resolves.toBeNull()
  })

  it('visibility loader: any other read failure throws — never silently all-visible', async () => {
    // A transient throttle must fail the publish (fail CLOSED), not re-expose
    // an owner-hidden trip on the fully-public atlas.
    ddbMock.on(GetCommand).rejects(
      Object.assign(new Error('Throughput exceeds the current capacity'), {
        name: 'ProvisionedThroughputExceededException',
      }),
    )
    const withheld = createDdbVisibilityLoader(ddb, 'ledger')
    await expect(withheld('t1')).rejects.toThrow('Throughput exceeds')
  })

  it.each([
    ['a STATE row with startedAt', true, { Item: { startedAt: '2026-07-04T16:00:00.000Z' } }],
    ['a STATE row without startedAt', false, { Item: { lastEventId: 'e1' } }],
    ['no STATE row', false, {}],
  ])('trip_start loader: %s → started: %s', async (_, started, output) => {
    ddbMock.on(GetCommand).resolves(output)
    await expect(createDdbTripStartedLoader(ddb, 'ledger')('t1')).resolves.toBe(started)
  })

  it('trip_start loader: reads startedAt consistently from the trip’s STATE row', async () => {
    ddbMock.on(GetCommand).resolves({})
    await createDdbTripStartedLoader(ddb, 'ledger')('t1')
    expect(ddbMock.commandCalls(GetCommand)[0]!.args[0].input).toEqual({
      TableName: 'ledger',
      Key: { pk: 'TRIP#t1', sk: 'STATE' },
      ConsistentRead: true,
      ProjectionExpression: 'startedAt',
    })
  })

  it('trip_start loader: a missing ledger table counts as started, as in the visibility loader', async () => {
    ddbMock.on(GetCommand).rejects(
      Object.assign(new Error('Requested resource not found'), { name: 'ResourceNotFoundException' }),
    )
    await expect(createDdbTripStartedLoader(ddb, 'ledger')('t1')).resolves.toBe(true)
  })

  it('trip_start loader: any other read failure throws, so the caller retries', async () => {
    ddbMock.on(GetCommand).rejects(new Error('throttled'))
    await expect(createDdbTripStartedLoader(ddb, 'ledger')('t1')).rejects.toThrow('throttled')
  })

  it('web writer stamps content type + cache control on JSON puts', async () => {
    s3Mock.on(PutObjectCommand).resolves({})
    const writer = createS3WebWriter(s3, 'web')
    await writer.putJson('trips/t/data.json', { a: 1 }, 'public, max-age=30')
    const input = s3Mock.commandCalls(PutObjectCommand)[0]!.args[0].input
    expect(input).toMatchObject({
      Bucket: 'web',
      Key: 'trips/t/data.json',
      ContentType: 'application/json',
      CacheControl: 'public, max-age=30',
    })
    expect(input.Body).toContain('"a": 1')
  })

  it('web writer getJson round-trips JSON and self-heals on absence/corruption', async () => {
    const writer = createS3WebWriter(s3, 'web')
    s3Mock
      .on(GetObjectCommand)
      .resolvesOnce({ Body: { transformToString: async () => '{"trips":[]}' } as never })
      // missing key → null (first publish ever), so the caller starts fresh
      .rejectsOnce(
        Object.assign(new Error('The specified key does not exist.'), { name: 'NoSuchKey' }),
      )
      // unparseable body → null: a corrupt index must never block a publish
      .resolvesOnce({ Body: { transformToString: async () => '{oops' } as never })
      // anything else (auth, throttle, network) still surfaces
      .rejectsOnce(Object.assign(new Error('denied'), { name: 'AccessDenied' }))

    await expect(writer.getJson('trips/index.json')).resolves.toEqual({ trips: [] })
    await expect(writer.getJson('trips/index.json')).resolves.toBeNull()
    await expect(writer.getJson('trips/index.json')).resolves.toBeNull()
    await expect(writer.getJson('trips/index.json')).rejects.toThrow('denied')
  })

  it('web writer deletePrefix lists in pages and batch-deletes every object', async () => {
    s3Mock
      .on(ListObjectsV2Command)
      .resolvesOnce({
        Contents: [{ Key: 'trips/t/data.json' }, { Key: 'trips/t/live.json' }],
        NextContinuationToken: 'more',
      })
      .resolvesOnce({ Contents: [{ Key: 'trips/t/assets/e1.jpg' }] })
    s3Mock.on(DeleteObjectsCommand).resolves({})

    const writer = createS3WebWriter(s3, 'web')
    await expect(writer.deletePrefix('trips/t/')).resolves.toBe(3)

    const lists = s3Mock.commandCalls(ListObjectsV2Command)
    expect(lists[0]!.args[0].input).toMatchObject({ Bucket: 'web', Prefix: 'trips/t/' })
    const deletes = s3Mock.commandCalls(DeleteObjectsCommand)
    expect(deletes).toHaveLength(2) // one batch per listed page
    expect(deletes[0]!.args[0].input.Delete?.Objects).toEqual([
      { Key: 'trips/t/data.json' },
      { Key: 'trips/t/live.json' },
    ])
    expect(deletes[1]!.args[0].input.Delete?.Objects).toEqual([{ Key: 'trips/t/assets/e1.jpg' }])
  })

  it('web writer deletePrefix throws when DeleteObjects reports per-key Errors', async () => {
    // Quiet-mode DeleteObjects resolves even when keys fail — failures arrive
    // ONLY in the Errors array. Swallowing them would let the takedown branch
    // report residuals deleted while the objects stay publicly fetchable; the
    // throw fails the λ so the async-invoke retry re-sweeps.
    s3Mock.on(ListObjectsV2Command).resolves({
      Contents: [{ Key: 'trips/t/data.json' }, { Key: 'trips/t/assets/e1.jpg' }],
    })
    s3Mock.on(DeleteObjectsCommand).resolves({
      Errors: [
        { Key: 'trips/t/assets/e1.jpg', Code: 'InternalError', Message: 'Please try again.' },
      ],
    })
    const writer = createS3WebWriter(s3, 'web')
    await expect(writer.deletePrefix('trips/t/')).rejects.toThrow('trips/t/assets/e1.jpg')
  })

  it('web writer deletePrefix is a no-op when nothing matches', async () => {
    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [] })
    const writer = createS3WebWriter(s3, 'web')
    await expect(writer.deletePrefix('trips/none/')).resolves.toBe(0)
    expect(s3Mock.commandCalls(DeleteObjectsCommand)).toHaveLength(0)
  })

  it('web writer getJsonWithEtag pairs the body with the S3 ETag', async () => {
    const writer = createS3WebWriter(s3, 'web')
    s3Mock
      .on(GetObjectCommand)
      .resolvesOnce({
        ETag: '"v1"',
        Body: { transformToString: async () => '{"trips":[]}' } as never,
      })
      // absent object → null (nothing to condition a write on yet)
      .rejectsOnce(
        Object.assign(new Error('The specified key does not exist.'), { name: 'NoSuchKey' }),
      )
      // corrupt body → body null but the ETag survives, so a conditional
      // rebuild can still atomically replace the broken object
      .resolvesOnce({ ETag: '"v2"', Body: { transformToString: async () => '{oops' } as never })

    await expect(writer.getJsonWithEtag('atlas/data.json')).resolves.toEqual({
      body: { trips: [] },
      etag: '"v1"',
    })
    await expect(writer.getJsonWithEtag('atlas/data.json')).resolves.toBeNull()
    await expect(writer.getJsonWithEtag('atlas/data.json')).resolves.toEqual({
      body: null,
      etag: '"v2"',
    })
  })

  it('web writer putJsonIf maps etag → If-Match and null → If-None-Match:*', async () => {
    s3Mock.on(PutObjectCommand).resolves({})
    const writer = createS3WebWriter(s3, 'web')
    await expect(
      writer.putJsonIf('atlas/data.json', { a: 1 }, 'public, max-age=30', '"v1"'),
    ).resolves.toBe(true)
    await expect(
      writer.putJsonIf('atlas/data.json', { a: 1 }, 'public, max-age=30', null),
    ).resolves.toBe(true)

    const calls = s3Mock.commandCalls(PutObjectCommand)
    expect(calls[0]!.args[0].input).toMatchObject({
      Bucket: 'web',
      Key: 'atlas/data.json',
      ContentType: 'application/json',
      CacheControl: 'public, max-age=30',
      IfMatch: '"v1"',
    })
    expect(calls[0]!.args[0].input.IfNoneMatch).toBeUndefined()
    expect(calls[1]!.args[0].input).toMatchObject({ IfNoneMatch: '*' })
    expect(calls[1]!.args[0].input.IfMatch).toBeUndefined()
  })

  it('web writer putJsonIf: losing the race returns false; real faults surface', async () => {
    s3Mock
      .on(PutObjectCommand)
      .rejectsOnce(Object.assign(new Error('At least one precondition failed'), {
        name: 'PreconditionFailed',
      }))
      .rejectsOnce(Object.assign(new Error('A conflicting conditional request is in progress'), {
        name: 'ConditionalRequestConflict',
      }))
      .rejectsOnce(Object.assign(new Error('denied'), { name: 'AccessDenied' }))
    const writer = createS3WebWriter(s3, 'web')
    await expect(writer.putJsonIf('k', {}, 'no-cache', '"v1"')).resolves.toBe(false)
    await expect(writer.putJsonIf('k', {}, 'no-cache', null)).resolves.toBe(false)
    await expect(writer.putJsonIf('k', {}, 'no-cache', '"v1"')).rejects.toThrow('denied')
  })

  it('archive reader paginates and yields only event.json keys', async () => {
    s3Mock
      .on(ListObjectsV2Command)
      .resolvesOnce({
        Contents: [{ Key: 'events/2026/06/26/e1/event.json' }, { Key: 'events/2026/06/26/e1/asset.jpg' }],
        NextContinuationToken: 'next',
      })
      .resolvesOnce({ Contents: [{ Key: 'events/2026/06/27/e2/event.json' }] })
    s3Mock.on(GetObjectCommand).resolves({
      Body: { transformToString: async () => '{"ok":true}' } as never,
    })
    const reader = createS3ArchiveReader(s3, 'archive')
    const keys: string[] = []
    for await (const key of reader.listEventKeys()) keys.push(key)
    expect(keys).toEqual(['events/2026/06/26/e1/event.json', 'events/2026/06/27/e2/event.json'])
    await expect(reader.get(keys[0]!)).resolves.toBe('{"ok":true}')
  })
})

describe('publisher λ wiring (manual invoke, PRD §9.2)', () => {
  const base = {
    WOS_WEB_BUCKET: 'web',
    WOS_ASSETS_BUCKET: 'assets',
    WOS_ZONES_TABLE: 'zones',
  }

  it('refuses to build without the privacy-critical env', () => {
    expect(() => portsFromEnv({})).toThrow('WOS_WEB_BUCKET')
    expect(() => portsFromEnv({ WOS_WEB_BUCKET: 'w' })).toThrow('WOS_ASSETS_BUCKET')
    // no zones table → no publish at all: the scrub layer is mandatory
    expect(() => portsFromEnv({ WOS_WEB_BUCKET: 'w', WOS_ASSETS_BUCKET: 'a' })).toThrow(
      'WOS_ZONES_TABLE',
    )
    expect(() => portsFromEnv(base)).toThrow('WOS_ARCHIVE_BUCKET')
  })

  it('builds archive-only, graph-only, and fallback source compositions', () => {
    expect(portsFromEnv({ ...base, WOS_ARCHIVE_BUCKET: 'archive' }).source).toBeDefined()
    expect(
      portsFromEnv({ ...base, WOS_GRAPH_URI: 'bolt://localhost:7687' }).source,
    ).toBeDefined()
    expect(
      portsFromEnv({
        ...base,
        WOS_GRAPH_URI: 'bolt://localhost:7687',
        WOS_ARCHIVE_BUCKET: 'archive',
      }).source,
    ).toBeDefined()
  })

  it('waits five seconds for a graph that does not answer, then loads the trip from the archive', async () => {
    const note = makeEnvelope({ eventId: eid(1), tripId: 't1', text: 'from the archive' })
    s3Mock
      .on(ListObjectsV2Command)
      .resolves({ Contents: [{ Key: `events/2026/06/26/${note.eventId}/event.json` }] })
    s3Mock.on(GetObjectCommand).resolves({
      Body: { transformToString: async () => JSON.stringify(note) } as never,
    })
    const sockets: Socket[] = []
    const silent = createServer((socket) => void sockets.push(socket.on('error', () => {})))
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const { source } = portsFromEnv({
        ...base,
        WOS_ARCHIVE_BUCKET: 'archive',
        WOS_GRAPH_URI: `bolt://127.0.0.1:${(silent.address() as AddressInfo).port}`,
      })
      const loaded = vi.fn()
      void source.load('t1').then(loaded, loaded)
      await vi.advanceTimersByTimeAsync(4_900)
      expect(loaded).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(200)
      expect(loaded.mock.lastCall?.[0]).toMatchObject({ events: [{ text: 'from the archive' }] })
    } finally {
      vi.useRealTimers()
      for (const socket of sockets) socket.destroy()
      silent.close()
    }
  })

  it('the handler demands a tripId', async () => {
    await expect(handler({})).rejects.toThrow('tripId')
  })

  it('wires the visibility guard whenever the ledger table is configured', () => {
    const env = { ...base, WOS_ARCHIVE_BUCKET: 'archive' }
    expect(portsFromEnv(env).withheldReason).toBeUndefined()
    expect(portsFromEnv({ ...env, WOS_LEDGER_TABLE: 'ledger' }).withheldReason).toBeDefined()
  })
})
