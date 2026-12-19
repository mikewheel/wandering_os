import { beforeEach, describe, expect, it } from 'vitest'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb'
import { mockClient } from 'aws-sdk-client-mock'
import { createDdbZoneLoader } from '../src/zones.js'

const ddbMock = mockClient(DynamoDBDocumentClient)
const load = createDdbZoneLoader(DynamoDBDocumentClient.from(new DynamoDBClient({})), 'wos-zones')

describe('privacy zones for the prompt', () => {
  beforeEach(() => ddbMock.reset())

  it('reads the list the zones API writes', async () => {
    const zone = {
      id: '0197d2a6-0000-4000-8000-00000000abcd',
      name: 'home',
      center: { lat: 1, lon: 2 },
      radiusM: 100,
      kind: 'home',
    }
    ddbMock.on(GetCommand, { Key: { pk: 'OWNER', sk: 'ZONES' } }).resolves({ Item: { zones: [zone] } })
    await expect(load()).resolves.toEqual([zone])
  })

  it('is empty when none are stored', async () => {
    ddbMock.on(GetCommand).resolves({})
    await expect(load()).resolves.toEqual([])
  })

  it('throws on a malformed zone, so no prompt is built without the scrub', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { zones: [{ name: 'home', radiusM: 'big' }] } })
    await expect(load()).rejects.toThrow()
  })
})
