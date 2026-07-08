import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, DeleteCommand, GetCommand } from '@aws-sdk/lib-dynamodb'
import { archiveKeyFor, cleanup, pollLedger } from '../src/smoke.js'

const ddbMock = mockClient(DynamoDBDocumentClient)
const s3Mock = mockClient(S3Client)

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-1' }))
const s3 = new S3Client({ region: 'us-east-1' })
const table = 'wos-ledger'
const bucket = 'wos-archive'
const eventId = '0197d2a6-aaaa-4bbb-8ccc-ddddeeeeffff'
const createdAt = '2026-06-03T18:24:07.412Z'
const key = { pk: `EV#${eventId}`, sk: 'META' }

// Silence cleanup's logger in tests.
const log = { info: () => {}, warn: () => {} }

beforeEach(() => {
  ddbMock.reset()
  s3Mock.reset()
})
afterEach(() => {
  delete process.env.WOS_GRAPH_URI
  delete process.env.WOS_MCP_URL
})

describe('archiveKeyFor fallback (mirrors services/archiver/src/handler.ts)', () => {
  it('computes events/{yyyy}/{mm}/{dd}/{eventId}/event.json from the UTC date', () => {
    // Same event as the archiver handler test → identical key.
    expect(archiveKeyFor(eventId, createdAt)).toBe(
      `events/2026/06/03/${eventId}/event.json`,
    )
  })
})

describe('pollLedger requires BOTH graphedAt and archivedAt (PRD §15)', () => {
  it('a row with graphedAt but no archivedAt does NOT pass', async () => {
    // Every GetItem returns graphed-only — poll must exhaust and return the
    // last-seen markers WITHOUT treating it as success.
    ddbMock.on(GetCommand).resolves({ Item: { graphedAt: 'g', status: 'produced' } })
    let t = 0
    const markers = await pollLedger(ddb, table, key, {
      timeoutMs: 30,
      intervalMs: 1,
      now: () => (t += 10),
    })
    expect(markers.graphedAt).toBe('g')
    expect(markers.archivedAt).toBeUndefined()
  })

  it('passes once both markers are present and captures s3EventKey', async () => {
    ddbMock.on(GetCommand).resolves({
      Item: {
        graphedAt: 'g',
        archivedAt: 'a',
        status: 'produced',
        s3EventKey: `events/2026/06/03/${eventId}/event.json`,
      },
    })
    const markers = await pollLedger(ddb, table, key, {
      timeoutMs: 1000,
      intervalMs: 1,
    })
    expect(markers.graphedAt).toBe('g')
    expect(markers.archivedAt).toBe('a')
    expect(markers.s3EventKey).toBe(`events/2026/06/03/${eventId}/event.json`)
  })
})

describe('cleanup deletes ledger row + archive object (PRD §15)', () => {
  it('issues a DeleteObject against the s3EventKey/bucket', async () => {
    ddbMock.on(DeleteCommand).resolves({})
    s3Mock.on(DeleteObjectCommand).resolves({})
    const s3Key = `events/2026/06/03/${eventId}/event.json`
    await cleanup(
      { ddb, s3, ledgerTable: table, archiveBucket: bucket, eventId, createdAt, s3EventKey: s3Key },
      log,
    )
    const del = s3Mock.commandCalls(DeleteObjectCommand)
    expect(del).toHaveLength(1)
    expect(del[0]!.args[0].input).toEqual({ Bucket: bucket, Key: s3Key })
    // ledger row deleted too
    expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(1)
  })

  it('falls back to the archiver key scheme when s3EventKey is absent', async () => {
    ddbMock.on(DeleteCommand).resolves({})
    s3Mock.on(DeleteObjectCommand).resolves({})
    await cleanup(
      { ddb, s3, ledgerTable: table, archiveBucket: bucket, eventId, createdAt },
      log,
    )
    const del = s3Mock.commandCalls(DeleteObjectCommand)
    expect(del).toHaveLength(1)
    expect(del[0]!.args[0].input.Key).toBe(archiveKeyFor(eventId, createdAt))
  })

  it('swallows a DeleteObject failure — the smoke still succeeds', async () => {
    ddbMock.on(DeleteCommand).resolves({})
    s3Mock.on(DeleteObjectCommand).rejects(new Error('AccessDenied'))
    await expect(
      cleanup(
        { ddb, s3, ledgerTable: table, archiveBucket: bucket, eventId, createdAt },
        log,
      ),
    ).resolves.toBeUndefined()
  })

  it('WARNs loudly when the graph node was asserted via MCP but no graph creds delete it', async () => {
    // The deploy job wires WOS_MCP_URL (so the smoke asserts the node exists)
    // but NOT the graph creds — so the DETACH DELETE is skipped and the smoke
    // node persists in the graph. That skip must be observable, not silent.
    ddbMock.on(DeleteCommand).resolves({})
    s3Mock.on(DeleteObjectCommand).resolves({})
    delete process.env.WOS_GRAPH_URI
    process.env.WOS_MCP_URL = 'https://mcp.example'
    const warnings: string[] = []
    await cleanup(
      { ddb, s3, ledgerTable: table, archiveBucket: bucket, eventId, createdAt },
      { info: () => {}, warn: (m) => warnings.push(m) },
    )
    expect(warnings.join('\n')).toMatch(/graph node NOT deleted.*WOS_GRAPH_URI/i)
  })

  it('does NOT warn about the graph when MCP was not used either', async () => {
    ddbMock.on(DeleteCommand).resolves({})
    s3Mock.on(DeleteObjectCommand).resolves({})
    delete process.env.WOS_GRAPH_URI
    delete process.env.WOS_MCP_URL
    const warnings: string[] = []
    await cleanup(
      { ddb, s3, ledgerTable: table, archiveBucket: bucket, eventId, createdAt },
      { info: () => {}, warn: (m) => warnings.push(m) },
    )
    expect(warnings.join('\n')).not.toMatch(/graph node NOT deleted/i)
  })
})
