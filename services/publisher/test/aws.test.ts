import { beforeEach, describe, expect, it } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import {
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

  it('visibility loader: hidden flag → true; absent item or field → visible', async () => {
    const isHidden = createDdbVisibilityLoader(ddb, 'ledger')
    ddbMock
      .on(GetCommand)
      .resolvesOnce({ Item: { pk: 'TRIP#t1', sk: 'STATE', visibility: 'hidden' } })
      .resolvesOnce({ Item: { pk: 'TRIP#t2', sk: 'STATE' } })
      .resolvesOnce({}) // no STATE row at all
    await expect(isHidden('t1')).resolves.toBe(true)
    await expect(isHidden('t2')).resolves.toBe(false)
    await expect(isHidden('t3')).resolves.toBe(false)
  })

  it('visibility loader: a missing ledger table means visible (sibling PR not landed)', async () => {
    ddbMock.on(GetCommand).rejects(
      Object.assign(new Error('Requested resource not found'), {
        name: 'ResourceNotFoundException',
      }),
    )
    const isHidden = createDdbVisibilityLoader(ddb, 'ledger')
    await expect(isHidden('t1')).resolves.toBe(false)
  })

  it('visibility loader: any other read failure throws — never silently all-visible', async () => {
    // A transient throttle must fail the publish (fail CLOSED), not re-expose
    // an owner-hidden trip on the fully-public atlas.
    ddbMock.on(GetCommand).rejects(
      Object.assign(new Error('Throughput exceeds the current capacity'), {
        name: 'ProvisionedThroughputExceededException',
      }),
    )
    const isHidden = createDdbVisibilityLoader(ddb, 'ledger')
    await expect(isHidden('t1')).rejects.toThrow('Throughput exceeds')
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
})
