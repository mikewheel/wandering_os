import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DynamoDBDocumentClient, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { mockClient } from 'aws-sdk-client-mock'
import type { Envelope } from '@wos/shared'
import { createInboxAskedGaps, createReplyEmitter } from '../src/emit.js'

const ddbMock = mockClient(DynamoDBDocumentClient)
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))

const reply: Envelope = {
  schema: 1,
  eventId: '0197d2a6-0000-8000-8000-00000000bee5',
  type: 'bot_reply',
  createdAt: '2026-07-02T18:00:00.000Z',
  tzOffsetMin: -420,
  tripId: 'trip-1',
  streamSessionId: null,
  text: 'That line means the pink boxes are worth it.',
  meta: { replyTo: '0197d2a6-0000-4000-8000-000000000042' },
}

const NOW = new Date('2026-07-02T18:00:01.000Z')

/** The receipt seq /v1/produce stamps into the ledger and echoes in its 202. */
const RECEIPT_SEQ = '01JZ8YB2C3D4E5F6G7H8J9K0M1'

describe('createReplyEmitter — tenet 2: events are the only write path', () => {
  beforeEach(() => ddbMock.reset())

  it('POSTs the reply as a multipart `event` part with the internal owner token, then writes the inbox item keyed by the receipt seq', async () => {
    ddbMock.on(PutCommand).resolves({})
    const fetchFn = vi.fn(
      async () =>
        new Response(`{"eventId":"x","duplicate":false,"seq":"${RECEIPT_SEQ}"}`, { status: 202 }),
    )
    const emit = createReplyEmitter(
      ddb,
      { produceUrl: 'https://api.example/v1/produce', ownerToken: 'owner-secret', inboxTable: 'wos-inbox' },
      fetchFn as unknown as typeof fetch,
      () => NOW,
    )
    await emit(reply)

    // ── the produce POST ──
    expect(fetchFn).toHaveBeenCalledTimes(1)
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.example/v1/produce')
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer owner-secret')
    const form = init.body as FormData
    expect(form).toBeInstanceOf(FormData)
    expect(JSON.parse(form.get('event') as string)).toEqual(reply)

    // ── the inbox item (pk INBOX, sk = the reply's ledger seq, envelope, ttl now+30d) ──
    const put = ddbMock.commandCalls(PutCommand)[0]!.args[0].input
    expect(put.TableName).toBe('wos-inbox')
    expect(put.Item!.pk).toBe('INBOX')
    expect(put.Item!.sk).toBe(RECEIPT_SEQ)
    expect(put.Item!.envelope).toEqual(reply)
    expect(put.Item!.ttl).toBe(Math.floor(NOW.getTime() / 1000) + 30 * 86_400)
  })

  it('duplicate delivery converges: the redelivered job overwrites the SAME inbox row', async () => {
    // ESM redelivers the job; produce answers duplicate:true with the ORIGINAL
    // receipt seq, so both puts key the same row — the phone sees one reply.
    const rows = new Map<string, Record<string, unknown>>()
    ddbMock.on(PutCommand).callsFake((input) => {
      rows.set(`${input.Item.pk}|${input.Item.sk}`, input.Item)
      return {}
    })
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(`{"eventId":"x","duplicate":false,"seq":"${RECEIPT_SEQ}"}`, { status: 202 }),
      )
      .mockResolvedValueOnce(
        new Response(`{"eventId":"x","duplicate":true,"seq":"${RECEIPT_SEQ}"}`, { status: 202 }),
      )
    const emit = createReplyEmitter(
      ddb,
      { produceUrl: 'https://api.example/v1/produce', ownerToken: 't', inboxTable: 'wos-inbox' },
      fetchFn as unknown as typeof fetch,
    )
    await expect(emit(reply)).resolves.toBeUndefined()
    await expect(emit(reply)).resolves.toBeUndefined()
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(2)
    expect(rows.size).toBe(1)
    expect([...rows.values()][0]!.sk).toBe(RECEIPT_SEQ)
  })

  it('throws when the produce response carries no valid receipt seq (retry instead of an unkeyed row)', async () => {
    ddbMock.on(PutCommand).resolves({})
    const fetchFn = vi.fn(async () => new Response('{"eventId":"x","duplicate":false}', { status: 202 }))
    const emit = createReplyEmitter(
      ddb,
      { produceUrl: 'https://api.example/v1/produce', ownerToken: 't', inboxTable: 'wos-inbox' },
      fetchFn as unknown as typeof fetch,
    )
    await expect(emit(reply)).rejects.toThrow(/seq/)
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0)
  })

  it('throws on a non-2xx produce response and never writes the inbox item', async () => {
    const fetchFn = vi.fn(async () => new Response('{"error":"missing or invalid bearer token"}', { status: 401 }))
    const emit = createReplyEmitter(
      ddb,
      { produceUrl: 'https://api.example/v1/produce', ownerToken: 'bad', inboxTable: 'wos-inbox' },
      fetchFn as unknown as typeof fetch,
    )
    await expect(emit(reply)).rejects.toThrow(/401/)
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0)
  })
})

describe('createInboxAskedGaps — previously-asked interview gaps', () => {
  beforeEach(() => ddbMock.reset())

  const inboxItem = (envelope: Partial<Envelope>) => ({
    pk: 'INBOX',
    sk: '01JZ8YB2C3D4E5F6G7H8J9K0M1',
    envelope: { ...reply, ...envelope },
  })

  it('returns gapStart/gapEnd of this trip’s interview replies, across pages', async () => {
    ddbMock
      .on(QueryCommand)
      .resolvesOnce({
        Items: [
          inboxItem({ meta: { replyTo: 'q1', gapStart: '2026-06-28T18:04:00.000Z', gapEnd: '2026-06-28T20:40:00.000Z' } }),
          inboxItem({ meta: { replyTo: 'q2' } }), // normal reply — no gap meta
        ],
        LastEvaluatedKey: { pk: 'INBOX', sk: 'cursor' },
      })
      .resolvesOnce({
        Items: [
          inboxItem({ tripId: 'other-trip', meta: { replyTo: 'q3', gapStart: 'x', gapEnd: 'y' } }),
          inboxItem({ meta: { replyTo: 'q4', gapStart: '2026-06-28T22:00:00.000Z', gapEnd: '2026-06-28T23:35:00.000Z' } }),
        ],
      })
    const listAsked = createInboxAskedGaps(ddb, 'wos-inbox')
    await expect(listAsked('trip-1')).resolves.toEqual([
      { gapStart: '2026-06-28T18:04:00.000Z', gapEnd: '2026-06-28T20:40:00.000Z' },
      { gapStart: '2026-06-28T22:00:00.000Z', gapEnd: '2026-06-28T23:35:00.000Z' },
    ])
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(2)
  })
})
