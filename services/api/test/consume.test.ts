import { beforeEach, describe, expect, it } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { hashToken, newSeq, type TokenEntry } from '@wos/shared'
import { createConsumeHandler, type ConsumeDeps } from '../src/consume.js'
import { apiEvent, parseBody } from './helpers.js'

const ddbMock = mockClient(DynamoDBDocumentClient)

const OWNER = 'owner-token'
const FRIEND = 'friend-token'
const tokens: TokenEntry[] = [
  { hash: hashToken(OWNER), role: 'owner' },
  { hash: hashToken(FRIEND), role: 'friend' },
]

const makeDeps = (): ConsumeDeps => ({
  ddb: DynamoDBDocumentClient.from(new DynamoDBClient({})),
  loadTokens: async () => tokens,
  env: { inboxTable: 'wos-inbox' },
})

const seqA = newSeq(1_700_000_000_000)
const seqB = newSeq(1_700_000_060_000)

const inboxItem = (seq: string) => ({
  pk: 'INBOX',
  sk: seq,
  envelope: {
    schema: 1,
    eventId: '0197d2a6-aaaa-4bbb-8ccc-ddddeeeeffff',
    type: 'bot_reply',
    createdAt: '2026-07-02T12:00:00.000Z',
    tzOffsetMin: null,
    tripId: 'trip-1',
    streamSessionId: null,
    text: 'What a spot.',
    meta: { replyTo: '0197d2a6-bbbb-4bbb-8ccc-ddddeeeeffff' },
    seq,
  },
})

beforeEach(() => {
  ddbMock.reset()
})

describe('GET /v1/consume (PRD §5.6)', () => {
  it('returns inbox items after the cursor with a nextCursor', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [inboxItem(seqA), inboxItem(seqB)] })
    const handler = createConsumeHandler(makeDeps())
    const result = await handler(
      apiEvent({
        method: 'GET',
        path: '/v1/consume',
        headers: { authorization: `Bearer ${OWNER}` },
        query: { limit: '10' },
      }),
    )
    expect(result.statusCode).toBe(200)
    const body = parseBody(result)
    expect((body.items as unknown[]).length).toBe(2)
    expect(body.nextCursor).toBe(seqB)

    const query = ddbMock.commandCalls(QueryCommand)[0]!.args[0].input
    expect(query.Limit).toBe(10)
    expect(query.KeyConditionExpression).toMatch(/pk = :pk/)
  })

  it('passes the cursor as an exclusive lower bound', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] })
    const handler = createConsumeHandler(makeDeps())
    const result = await handler(
      apiEvent({
        method: 'GET',
        path: '/v1/consume',
        headers: { authorization: `Bearer ${OWNER}` },
        query: { cursor: seqA },
      }),
    )
    expect(result.statusCode).toBe(200)
    expect(parseBody(result)).toEqual({ items: [], nextCursor: seqA })
    const query = ddbMock.commandCalls(QueryCommand)[0]!.args[0].input
    expect(query.KeyConditionExpression).toMatch(/sk > :cursor/)
    expect(query.ExpressionAttributeValues?.[':cursor']).toBe(seqA)
  })

  it('400s an invalid cursor', async () => {
    const handler = createConsumeHandler(makeDeps())
    const result = await handler(
      apiEvent({
        method: 'GET',
        path: '/v1/consume',
        headers: { authorization: `Bearer ${OWNER}` },
        query: { cursor: 'not-a-ulid' },
      }),
    )
    expect(result.statusCode).toBe(400)
    expect(parseBody(result).error).toMatch(/cursor/i)
  })

  it('clamps limit to [1, 50] and defaults to 50', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] })
    const handler = createConsumeHandler(makeDeps())
    await handler(
      apiEvent({ method: 'GET', path: '/v1/consume', headers: { authorization: `Bearer ${OWNER}` } }),
    )
    await handler(
      apiEvent({
        method: 'GET',
        path: '/v1/consume',
        headers: { authorization: `Bearer ${OWNER}` },
        query: { limit: '9999' },
      }),
    )
    const limits = ddbMock.commandCalls(QueryCommand).map((c) => c.args[0].input.Limit)
    expect(limits).toEqual([50, 50])
  })

  it('is owner-only', async () => {
    const handler = createConsumeHandler(makeDeps())
    const friendResult = await handler(
      apiEvent({ method: 'GET', path: '/v1/consume', headers: { authorization: `Bearer ${FRIEND}` } }),
    )
    expect(friendResult.statusCode).toBe(403)
    const anonResult = await handler(apiEvent({ method: 'GET', path: '/v1/consume', headers: {} }))
    expect(anonResult.statusCode).toBe(401)
  })
})
