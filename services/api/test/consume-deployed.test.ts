import { afterEach, describe, expect, it, vi } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import { DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb'
import { hashToken, newSeq } from '@wos/shared'
import { handler } from '../src/consume.js'
import { apiEvent, parseBody } from './helpers.js'

// The deployed handler builds its own dependencies on the first request; only
// DynamoDB is replaced.
const ddbMock = mockClient(DynamoDBDocumentClient)

afterEach(() => vi.unstubAllEnvs())

describe('the deployed consume handler', () => {
  it('reads the inbox table, and asks the ledger table what was deleted', async () => {
    vi.stubEnv('AWS_REGION', 'us-east-1')
    vi.stubEnv('WOS_TOKENS', JSON.stringify([{ hash: hashToken('owner-token'), role: 'owner' }]))
    vi.stubEnv('WOS_INBOX_TABLE', 'wos-inbox')
    vi.stubEnv('WOS_LEDGER_TABLE', 'wos-ledger')
    const sk = newSeq()
    const envelope = { eventId: 'reply', type: 'bot_reply', tripId: null, meta: { replyTo: 'question' } }
    ddbMock.on(QueryCommand, { TableName: 'wos-inbox' }).resolves({ Items: [{ pk: 'INBOX', sk, envelope }] })
    ddbMock.on(GetCommand).resolves({})
    ddbMock
      .on(GetCommand, { TableName: 'wos-ledger', Key: { pk: 'REV#UNTRIPPED', sk: 'question' } })
      .resolves({ Item: { deletedAt: '2026-12-23T18:00:00.000Z' } })

    const result = await handler(
      apiEvent({ method: 'GET', path: '/v1/consume', headers: { authorization: 'Bearer owner-token' } }),
    )

    expect(parseBody(result)).toEqual({ items: [], nextCursor: sk })
  })
})
