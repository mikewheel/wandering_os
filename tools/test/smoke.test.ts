import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, DeleteCommand, GetCommand } from '@aws-sdk/lib-dynamodb'
import type { Envelope } from '@wos/shared'
import {
  SMOKE_UPLOAD,
  archiveKeyFor,
  checkMissingUpload,
  checkPromotion,
  cleanup,
  mcpReturned,
  pollLedger,
  postEvent,
  uploadThroughLink,
} from '../src/smoke.js'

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

describe('the MCP check', () => {
  const answer = (result: object): string => JSON.stringify({ jsonrpc: '2.0', id: 1, result })
  const text = (value: string) => [{ type: 'text', text: value }]

  it('passes when get_event returns the event', () => {
    expect(mcpReturned(answer({ content: text(JSON.stringify({ event: { eventId } })) }), eventId)).toBe(true)
  })

  it.each([
    ['says that there is no such event, which names the id', answer({ content: text(`no event ${eventId} is available`), isError: true })],
    ['returns another event', answer({ content: text(JSON.stringify({ event: { eventId: 'other', text: eventId } })) })],
    ['refuses the call', JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: `bad ${eventId}` } })],
    ['is no JSON', `<html>${eventId}</html>`],
  ])('fails when the answer %s', (_what, body) => {
    expect(mcpReturned(body, eventId)).toBe(false)
  })
})

describe('upload checks (attachments over 4 MB)', () => {
  const apiUrl = 'https://api.example'
  const token = 'owner-token'
  const uploadKey = `uploads/${eventId}/attachment.bin`
  const link = {
    uploadKey,
    url: `https://wos-assets.s3.us-east-1.amazonaws.com/${uploadKey}?X-Amz-Signature=abc`,
    method: 'PUT',
    headers: { 'content-type': 'application/octet-stream' },
    expiresAt: '2026-12-22T09:15:00.000Z',
  }
  const note: Envelope = {
    schema: 1,
    eventId,
    type: 'note',
    createdAt,
    tzOffsetMin: null,
    tripId: null,
    streamSessionId: null,
    text: 'wos smoke test — safe to delete',
    meta: { smoke: true },
  }

  interface Call {
    url: string
    method?: string
    headers: Record<string, string>
    body: unknown
  }

  /** A fetch that answers from a script and records what it was asked. */
  const scripted = (...answers: [status: number, body: unknown][]) => {
    const calls: Call[] = []
    const queue = [...answers]
    const fake = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        method: init?.method,
        headers: Object.fromEntries(
          Object.entries((init?.headers ?? {}) as Record<string, string>).map(([name, value]) => [
            name.toLowerCase(),
            value,
          ]),
        ),
        body: init?.body,
      })
      const [status, body] = queue.shift() ?? [500, 'no scripted answer']
      // the Response constructor refuses a body on 204
      const content = status === 204 ? null : typeof body === 'string' ? body : JSON.stringify(body)
      return new Response(content, { status })
    }) as typeof fetch
    return { fetch: fake, calls }
  }

  /** The JSON of the `event` part of a multipart produce body. */
  const eventPart = (call: Call): Record<string, unknown> => {
    const body = String(call.body)
    const start = body.indexOf('{')
    const end = body.lastIndexOf('}')
    return JSON.parse(body.slice(start, end + 1))
  }

  describe('uploadThroughLink', () => {
    it('asks /v1/uploads for a link with the owner token, then PUTs the bytes as the link says', async () => {
      const { fetch, calls } = scripted([200, link], [200, ''])
      const key = await uploadThroughLink({ apiUrl, token, fetch }, eventId, SMOKE_UPLOAD)

      expect(key).toBe(uploadKey)
      expect(calls).toHaveLength(2)
      expect(calls[0]!.url).toBe('https://api.example/v1/uploads')
      expect(calls[0]!.method).toBe('POST')
      expect(calls[0]!.headers).toMatchObject({
        authorization: 'Bearer owner-token',
        'content-type': 'application/json',
      })
      expect(JSON.parse(String(calls[0]!.body))).toEqual({
        eventId,
        contentType: 'application/octet-stream',
        bytes: SMOKE_UPLOAD.length,
      })

      expect(calls[1]!.url).toBe(link.url)
      expect(calls[1]!.method).toBe('PUT')
      // every returned header, and nothing else: the link is the credential
      expect(calls[1]!.headers).toEqual({ 'content-type': 'application/octet-stream' })
      expect(Buffer.from(calls[1]!.body as Uint8Array).equals(SMOKE_UPLOAD)).toBe(true)
    })

    it('uploads a few bytes, so a leftover costs nothing', () => {
      expect(SMOKE_UPLOAD.length).toBe(16)
    })

    it.each([404, 403, 500])('fails when /v1/uploads answers %i, and uploads nothing', async (status) => {
      const { fetch, calls } = scripted([status, { error: 'nope' }])
      await expect(uploadThroughLink({ apiUrl, token, fetch }, eventId, SMOKE_UPLOAD)).rejects.toThrow(
        new RegExp(`/v1/uploads returned ${status}.*nope`),
      )
      expect(calls).toHaveLength(1)
    })

    it.each([201, 204, 400, 403, 500])('fails when S3 answers %i to the PUT', async (status) => {
      const s3Error = '<Error><Code>SignatureDoesNotMatch</Code></Error>'
      const { fetch } = scripted([200, link], [status, s3Error])
      await expect(uploadThroughLink({ apiUrl, token, fetch }, eventId, SMOKE_UPLOAD)).rejects.toThrow(
        new RegExp(`PUT to the upload link returned ${status}`),
      )
    })

    it('reports what S3 said about a refused PUT', async () => {
      const { fetch } = scripted([200, link], [403, '<Error><Code>SignatureDoesNotMatch</Code></Error>'])
      await expect(uploadThroughLink({ apiUrl, token, fetch }, eventId, SMOKE_UPLOAD)).rejects.toThrow(
        /SignatureDoesNotMatch/,
      )
    })
  })

  describe('postEvent', () => {
    it('posts the event as a multipart `event` part with the owner token', async () => {
      const { fetch, calls } = scripted([202, { eventId, duplicate: false, seq: 's' }])
      const response = await postEvent({ apiUrl, token, fetch }, note)

      expect(response.status).toBe(202)
      expect(calls[0]!.url).toBe('https://api.example/v1/produce')
      expect(calls[0]!.method).toBe('POST')
      expect(calls[0]!.headers.authorization).toBe('Bearer owner-token')
      const boundary = /^multipart\/form-data; boundary=(.+)$/.exec(calls[0]!.headers['content-type']!)
      expect(boundary).not.toBeNull()
      const body = String(calls[0]!.body)
      expect(body.startsWith(`--${boundary![1]}\r\nContent-Disposition: form-data; name="event"\r\n`)).toBe(
        true,
      )
      expect(body.endsWith(`\r\n--${boundary![1]}--\r\n`)).toBe(true)
      expect(eventPart(calls[0]!)).toEqual(note)
    })
  })

  describe('checkPromotion', () => {
    it('posts the event again with the reference and passes on 202 duplicate', async () => {
      const { fetch, calls } = scripted([202, { eventId, duplicate: true, seq: 's' }])
      await checkPromotion({ apiUrl, token, fetch }, note, uploadKey)

      expect(calls).toHaveLength(1)
      expect(calls[0]!.url).toBe('https://api.example/v1/produce')
      expect(eventPart(calls[0]!)).toEqual({ ...note, attachment: { uploadKey } })
    })

    it.each([
      ['409', 409, { error: 'attachment upload not found', code: 'upload_missing' }],
      ['500', 500, { error: 'internal error — event kept in outbox, retry later' }],
      ['413', 413, { error: 'too large' }],
    ])('fails on %s, with the answer in the message', async (_label, status, body) => {
      const { fetch } = scripted([status, body])
      await expect(checkPromotion({ apiUrl, token, fetch }, note, uploadKey)).rejects.toThrow(
        new RegExp(`returned ${status}.*${body.error}`),
      )
    })

    it('fails when the answer is not a duplicate: the event went to Kafka a second time', async () => {
      const { fetch } = scripted([202, { eventId, duplicate: false, seq: 's' }])
      await expect(checkPromotion({ apiUrl, token, fetch }, note, uploadKey)).rejects.toThrow(
        /duplicate/,
      )
    })
  })

  describe('checkMissingUpload', () => {
    it('references a file that was never uploaded, for a new event id, and passes on 409 upload_missing', async () => {
      const { fetch, calls } = scripted([409, { error: 'attachment upload not found', code: 'upload_missing' }])
      await checkMissingUpload({ apiUrl, token, fetch })

      expect(calls).toHaveLength(1)
      expect(calls[0]!.url).toBe('https://api.example/v1/produce')
      const event = eventPart(calls[0]!)
      expect(event.eventId).toMatch(/^[0-9a-f-]{36}$/)
      expect(event.eventId).not.toBe(eventId)
      expect(event.attachment).toEqual({ uploadKey: `uploads/${String(event.eventId)}/attachment.bin` })
    })

    it('uses a new event id on every call', async () => {
      const { fetch, calls } = scripted(
        [409, { error: 'x', code: 'upload_missing' }],
        [409, { error: 'x', code: 'upload_missing' }],
      )
      await checkMissingUpload({ apiUrl, token, fetch })
      await checkMissingUpload({ apiUrl, token, fetch })
      expect(eventPart(calls[0]!).eventId).not.toBe(eventPart(calls[1]!).eventId)
    })

    it.each([
      ['202: produce accepted an event whose file does not exist', 202, { duplicate: false }],
      ['409 without the code', 409, { error: 'conflict' }],
      ['500: produce could not tell a missing file from a denied one', 500, { error: 'internal error' }],
      ['a body that is not JSON', 409, '<html>'],
    ])('fails on %s', async (_label, status, body) => {
      const { fetch } = scripted([status, body])
      await expect(checkMissingUpload({ apiUrl, token, fetch })).rejects.toThrow(
        new RegExp(`expected 409 upload_missing.*returned ${status}`),
      )
    })
  })
})
