import { beforeEach, describe, expect, it } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { hashToken, type TokenEntry } from '@wos/shared'
import { createZonesHandler, type ZonesDeps } from '../src/zones.js'
import { apiEvent, parseBody } from './helpers.js'

const ddbMock = mockClient(DynamoDBDocumentClient)

const OWNER = 'owner-token'
const FRIEND = 'friend-token'
const tokens: TokenEntry[] = [
  { hash: hashToken(OWNER), role: 'owner' },
  { hash: hashToken(FRIEND), role: 'friend' },
]

const makeDeps = (): ZonesDeps => ({
  ddb: DynamoDBDocumentClient.from(new DynamoDBClient({})),
  loadTokens: async () => tokens,
  env: { zonesTable: 'wos-zones' },
})

const zones = [
  {
    id: 'z1',
    name: 'West End',
    center: { lat: 37.775, lon: -122.42 },
    radiusM: 400,
    kind: 'home',
  },
]

beforeEach(() => {
  ddbMock.reset()
  ddbMock.on(PutCommand).resolves({})
  ddbMock.on(GetCommand).resolves({ Item: { pk: 'OWNER', sk: 'ZONES', zones } })
})

describe('PUT /v1/privacy-zones (PRD §4.6/§5.6)', () => {
  it('stores the full zone list for the owner', async () => {
    const handler = createZonesHandler(makeDeps())
    const result = await handler(
      apiEvent({
        method: 'PUT',
        path: '/v1/privacy-zones',
        headers: { authorization: `Bearer ${OWNER}`, 'content-type': 'application/json' },
        body: JSON.stringify({ zones }),
        isBase64Encoded: false,
      }),
    )
    expect(result.statusCode).toBe(200)
    const put = ddbMock.commandCalls(PutCommand)[0]!.args[0].input
    expect(put.TableName).toBe('wos-zones')
    expect(put.Item?.zones).toHaveLength(1)
  })

  it('accepts polygon geofence zones with a maskTo target (West End → North Station)', async () => {
    const handler = createZonesHandler(makeDeps())
    const polygonZone = {
      // NOTE: the shipped app decodes zone ids as UUIDs — real deployments
      // must mint UUID ids or the phone's zone sync rejects the whole list
      id: '0197f4a1-9999-4000-8000-000000000001',
      name: 'West End (Boston)',
      kind: 'home',
      center: { lat: 42.3651, lon: -71.0645 },
      radiusM: 800,
      polygon: [
        [-71.071, 42.3608],
        [-71.0672, 42.3689],
        [-71.058, 42.3655],
        [-71.0602, 42.3607],
      ],
      maskTo: { lat: 42.36664, lon: -71.06196, name: 'North Station commuter rail platform' },
    }
    const result = await handler(
      apiEvent({
        method: 'PUT',
        path: '/v1/privacy-zones',
        headers: { authorization: `Bearer ${OWNER}`, 'content-type': 'application/json' },
        body: JSON.stringify({ zones: [polygonZone] }),
        isBase64Encoded: false,
      }),
    )
    expect(result.statusCode).toBe(200)
    const put = ddbMock.commandCalls(PutCommand)[0]!.args[0].input
    expect((put.Item?.zones as unknown[])[0]).toMatchObject({
      polygon: polygonZone.polygon,
      maskTo: polygonZone.maskTo,
    })
  })

  it('rejects invalid zones with a zod summary', async () => {
    const handler = createZonesHandler(makeDeps())
    const result = await handler(
      apiEvent({
        method: 'PUT',
        path: '/v1/privacy-zones',
        headers: { authorization: `Bearer ${OWNER}`, 'content-type': 'application/json' },
        body: JSON.stringify({ zones: [{ id: 'bad' }] }),
        isBase64Encoded: false,
      }),
    )
    expect(result.statusCode).toBe(400)
  })

  it('friend tokens cannot read or write zones', async () => {
    const handler = createZonesHandler(makeDeps())
    for (const method of ['PUT', 'GET']) {
      const result = await handler(
        apiEvent({
          method,
          path: '/v1/privacy-zones',
          headers: { authorization: `Bearer ${FRIEND}` },
          body: method === 'PUT' ? JSON.stringify({ zones }) : undefined,
          isBase64Encoded: false,
        }),
      )
      expect(result.statusCode).toBe(403)
    }
  })
})

describe('GET /v1/privacy-zones', () => {
  it('returns the stored list for client sync on launch', async () => {
    const handler = createZonesHandler(makeDeps())
    const result = await handler(
      apiEvent({
        method: 'GET',
        path: '/v1/privacy-zones',
        headers: { authorization: `Bearer ${OWNER}` },
      }),
    )
    expect(result.statusCode).toBe(200)
    // pre-guard stored item (no version attribute) reads as version 1
    expect(parseBody(result)).toEqual({ zones, version: 1 })
  })

  it('returns an empty list when none stored', async () => {
    ddbMock.on(GetCommand).resolves({})
    const handler = createZonesHandler(makeDeps())
    const result = await handler(
      apiEvent({
        method: 'GET',
        path: '/v1/privacy-zones',
        headers: { authorization: `Bearer ${OWNER}` },
      }),
    )
    expect(parseBody(result)).toEqual({ zones: [], version: 0 })
  })
})

describe('zone-list version guard (JULY4 report S1 — lost-update protection)', () => {
  // PUT is full-list replace; without a version check a stale client silently
  // clobbers polygon zones minted elsewhere. Clients cache `version` from
  // GET/PUT responses and send it back as If-Match (plain integer, no quotes
  // — though quoted ETag-style values are tolerated). Old clients that never
  // send If-Match still write unconditionally: no protection, but no break.
  const putEvent = (ifMatch?: string) =>
    apiEvent({
      method: 'PUT',
      path: '/v1/privacy-zones',
      headers: {
        authorization: `Bearer ${OWNER}`,
        'content-type': 'application/json',
        ...(ifMatch !== undefined ? { 'if-match': ifMatch } : {}),
      },
      body: JSON.stringify({ zones }),
      isBase64Encoded: false,
    })

  it('GET returns the stored version (missing field reads as 1)', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { pk: 'OWNER', sk: 'ZONES', zones, version: 4 } })
    const result = await createZonesHandler(makeDeps())(
      apiEvent({ method: 'GET', path: '/v1/privacy-zones', headers: { authorization: `Bearer ${OWNER}` } }),
    )
    expect(parseBody(result)).toEqual({ zones, version: 4 })
    // pre-guard item (no version attribute) → version 1
    ddbMock.on(GetCommand).resolves({ Item: { pk: 'OWNER', sk: 'ZONES', zones } })
    const legacy = await createZonesHandler(makeDeps())(
      apiEvent({ method: 'GET', path: '/v1/privacy-zones', headers: { authorization: `Bearer ${OWNER}` } }),
    )
    expect(parseBody(legacy)).toEqual({ zones, version: 1 })
  })

  it('GET with nothing stored reports version 0', async () => {
    ddbMock.on(GetCommand).resolves({})
    const result = await createZonesHandler(makeDeps())(
      apiEvent({ method: 'GET', path: '/v1/privacy-zones', headers: { authorization: `Bearer ${OWNER}` } }),
    )
    expect(parseBody(result)).toEqual({ zones: [], version: 0 })
  })

  it('old client (no If-Match) still writes; version increments', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { pk: 'OWNER', sk: 'ZONES', zones, version: 2 } })
    const result = await createZonesHandler(makeDeps())(putEvent())
    expect(result.statusCode).toBe(200)
    expect(parseBody(result)).toMatchObject({ version: 3 })
    const put = ddbMock.commandCalls(PutCommand)[0]!.args[0].input
    expect(put.Item?.version).toBe(3)
    expect(put.ConditionExpression).toContain('#v')
  })

  it('matching If-Match writes and returns the new version', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { pk: 'OWNER', sk: 'ZONES', zones, version: 2 } })
    const result = await createZonesHandler(makeDeps())(putEvent('2'))
    expect(result.statusCode).toBe(200)
    expect(parseBody(result)).toMatchObject({ version: 3 })
  })

  it('quoted ETag-style If-Match is tolerated', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { pk: 'OWNER', sk: 'ZONES', zones, version: 2 } })
    const result = await createZonesHandler(makeDeps())(putEvent('"2"'))
    expect(result.statusCode).toBe(200)
  })

  it('stale If-Match gets 409 and does NOT write', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { pk: 'OWNER', sk: 'ZONES', zones, version: 5 } })
    const result = await createZonesHandler(makeDeps())(putEvent('3'))
    expect(result.statusCode).toBe(409)
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0)
  })

  it('a conditional-write race (bump between read and write) is a 409, not a clobber', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { pk: 'OWNER', sk: 'ZONES', zones, version: 2 } })
    ddbMock.on(PutCommand).rejects(
      Object.assign(new Error('conditional failed'), { name: 'ConditionalCheckFailedException' }),
    )
    const result = await createZonesHandler(makeDeps())(putEvent('2'))
    expect(result.statusCode).toBe(409)
  })

  it('first-ever PUT (empty store) writes version 1', async () => {
    ddbMock.on(GetCommand).resolves({})
    const result = await createZonesHandler(makeDeps())(putEvent())
    expect(result.statusCode).toBe(200)
    expect(parseBody(result)).toMatchObject({ version: 1 })
    const put = ddbMock.commandCalls(PutCommand)[0]!.args[0].input
    expect(put.ConditionExpression).toContain('attribute_not_exists(pk)')
  })
})
