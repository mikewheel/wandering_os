import { beforeEach, describe, expect, it } from 'vitest'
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
  createDdbVisibilityLoader,
  createDdbZoneLoader,
  createS3ArchiveReader,
  createS3WebWriter,
} from '../src/aws.js'
import { portsFromEnv, handler } from '../src/handler.js'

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

  it('visibility loader reads TRIP#<id>/STATE — hidden flag, else visible', async () => {
    const load = createDdbVisibilityLoader(ddb, 'ledger-table')
    ddbMock.on(GetCommand).resolves({ Item: { pk: 'TRIP#t1', sk: 'STATE', visibility: 'hidden' } })
    await expect(load('t1')).resolves.toBe('hidden')
    const key = ddbMock.commandCalls(GetCommand)[0]!.args[0].input
    expect(key).toMatchObject({ TableName: 'ledger-table', Key: { pk: 'TRIP#t1', sk: 'STATE' } })

    // absent flag = visible (UNPUBLISH plan: default is visible)
    ddbMock.on(GetCommand).resolves({ Item: { pk: 'TRIP#t1', sk: 'STATE', status: 'live' } })
    await expect(load('t1')).resolves.toBe('visible')

    // unknown trip = visible: existence is the API's 404 concern, not the guard's
    ddbMock.on(GetCommand).resolves({})
    await expect(load('t1')).resolves.toBe('visible')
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

  it('the handler demands a tripId', async () => {
    await expect(handler({})).rejects.toThrow('tripId')
  })

  it('wires the visibility guard whenever the ledger table is configured', () => {
    const env = { ...base, WOS_ARCHIVE_BUCKET: 'archive' }
    expect(portsFromEnv(env).loadVisibility).toBeUndefined()
    expect(portsFromEnv({ ...env, WOS_LEDGER_TABLE: 'ledger' }).loadVisibility).toBeDefined()
  })
})
