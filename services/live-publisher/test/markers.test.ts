import { beforeEach, describe, expect, it } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb'
import { createDdbMarkerStore } from '../src/markers.js'
import { depsFromEnv } from '../src/handler.js'

const ddbMock = mockClient(DynamoDBDocumentClient)
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))

beforeEach(() => ddbMock.reset())

describe('DDB publish marker (TRIP#<id>/PUBLISH in the §5.7 ledger table)', () => {
  it('round-trips the marker without leaking pk/sk', async () => {
    const store = createDdbMarkerStore(ddb, 'ledger')
    ddbMock.on(GetCommand).resolves({
      Item: {
        pk: 'TRIP#t1',
        sk: 'PUBLISH',
        lastPublishedAt: '2026-07-02T16:00:00.000Z',
        headEventId: 'e9',
        pendingSince: '2026-07-02T16:00:30.000Z',
      },
    })
    await expect(store.get('t1')).resolves.toEqual({
      lastPublishedAt: '2026-07-02T16:00:00.000Z',
      headEventId: 'e9',
      pendingSince: '2026-07-02T16:00:30.000Z',
    })

    ddbMock.on(GetCommand).resolves({})
    await expect(store.get('t2')).resolves.toBeUndefined()

    await store.put('t1', { lastPublishedAt: '2026-07-02T16:01:00.000Z' })
    expect(ddbMock.commandCalls(PutCommand)[0]!.args[0].input).toMatchObject({
      TableName: 'ledger',
      Item: { pk: 'TRIP#t1', sk: 'PUBLISH', lastPublishedAt: '2026-07-02T16:01:00.000Z' },
    })
  })

  it('the atlas marker lives on its own pk (ATLAS/PUBLISH) — outside TRIP#<id>', async () => {
    // A trip literally named '__atlas__' therefore cannot collide with the
    // homepage-atlas debounce sentinel (PRD §9.7).
    const store = createDdbMarkerStore(ddb, 'ledger')
    ddbMock.on(GetCommand).resolves({
      Item: {
        pk: 'ATLAS',
        sk: 'PUBLISH',
        lastPublishedAt: '2026-07-02T16:00:00.000Z',
        pendingSince: '2026-07-02T16:00:30.000Z',
      },
    })
    await expect(store.getAtlas()).resolves.toEqual({
      lastPublishedAt: '2026-07-02T16:00:00.000Z',
      pendingSince: '2026-07-02T16:00:30.000Z',
    })
    expect(ddbMock.commandCalls(GetCommand)[0]!.args[0].input).toMatchObject({
      TableName: 'ledger',
      Key: { pk: 'ATLAS', sk: 'PUBLISH' },
    })

    await store.putAtlas({ lastPublishedAt: '2026-07-02T16:01:00.000Z' })
    expect(ddbMock.commandCalls(PutCommand)[0]!.args[0].input).toMatchObject({
      TableName: 'ledger',
      Item: { pk: 'ATLAS', sk: 'PUBLISH', lastPublishedAt: '2026-07-02T16:01:00.000Z' },
    })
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
    expect(deps.markers).toBeDefined()
  })
})
