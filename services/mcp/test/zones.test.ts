import { describe, expect, it, vi } from 'vitest'
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { mockClient } from 'aws-sdk-client-mock'
import type { PrivacyZone } from '@wos/shared'
import { cachedZoneSource, createDdbZoneSource } from '../src/zones.js'

const ZONE: PrivacyZone = {
  id: 'z1',
  name: 'home',
  center: { lat: 40.7, lon: -74 },
  radiusM: 400,
  kind: 'home',
}

describe('createDdbZoneSource', () => {
  it('loads and validates the owner zone list', async () => {
    const ddbMock = mockClient(DynamoDBDocumentClient)
    ddbMock.on(GetCommand).resolves({ Item: { pk: 'OWNER', sk: 'ZONES', zones: [ZONE] } })
    const source = createDdbZoneSource(
      DynamoDBDocumentClient.from(new DynamoDBClient({})),
      'zones-table',
    )
    await expect(source.load()).resolves.toEqual([ZONE])
    expect(ddbMock.commandCalls(GetCommand)[0]?.args[0]?.input).toEqual({
      TableName: 'zones-table',
      Key: { pk: 'OWNER', sk: 'ZONES' },
    })
  })

  it('returns [] when no zones are stored yet', async () => {
    const ddbMock = mockClient(DynamoDBDocumentClient)
    ddbMock.on(GetCommand).resolves({})
    const source = createDdbZoneSource(
      DynamoDBDocumentClient.from(new DynamoDBClient({})),
      'zones-table',
    )
    await expect(source.load()).resolves.toEqual([])
  })

  it('throws (fails closed) on malformed zone data — privacy over availability', async () => {
    const ddbMock = mockClient(DynamoDBDocumentClient)
    ddbMock.on(GetCommand).resolves({ Item: { zones: [{ id: 'bad' }] } })
    const source = createDdbZoneSource(
      DynamoDBDocumentClient.from(new DynamoDBClient({})),
      'zones-table',
    )
    await expect(source.load()).rejects.toThrow()
  })
})

describe('cachedZoneSource', () => {
  it('caches for the TTL and reloads after', async () => {
    const load = vi.fn().mockResolvedValue([ZONE])
    let t = 0
    const source = cachedZoneSource({ load }, 60_000, () => t)
    await source.load()
    t = 59_999
    await source.load()
    expect(load).toHaveBeenCalledTimes(1)
    t = 60_000
    await source.load()
    expect(load).toHaveBeenCalledTimes(2)
  })
})
