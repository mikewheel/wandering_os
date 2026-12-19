import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3'
import {
  DynamoDBDocumentClient,
  PutCommand,
  GetCommand,
  UpdateCommand,
  DeleteCommand,
} from '@aws-sdk/lib-dynamodb'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { hashToken, isSeq, type Envelope, type TokenEntry } from '@wos/shared'
import { createProduceHandler, type ProduceDeps } from '../src/produce.js'
import { apiEvent, multipartBody, parseBody, readFixture } from './helpers.js'

const s3Mock = mockClient(S3Client)
const ddbMock = mockClient(DynamoDBDocumentClient)

const OWNER = 'owner-token'
const FRIEND = 'friend-token'
const tokens: TokenEntry[] = [
  { hash: hashToken(OWNER), role: 'owner' },
  { hash: hashToken(FRIEND), role: 'friend' },
]

const boundary = 'Boundary-TEST'
const contentType = `multipart/form-data; boundary=${boundary}`

const makeDeps = (): { deps: ProduceDeps; sent: Envelope[][] } => {
  const sent: Envelope[][] = []
  const deps: ProduceDeps = {
    s3: new S3Client({}),
    ddb: DynamoDBDocumentClient.from(new DynamoDBClient({})),
    sendEnvelopes: vi.fn(async (envelopes: Envelope[]) => {
      sent.push(envelopes)
    }),
    loadTokens: async () => tokens,
    env: { assetsBucket: 'wos-assets', ledgerTable: 'wos-ledger' },
    now: () => new Date('2026-07-02T09:00:00.000Z'),
  }
  return { deps, sent }
}

const post = (body: Buffer, token: string | null = OWNER, extraParts?: Record<string, string>) =>
  apiEvent({
    headers: {
      'content-type': contentType,
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      ...extraParts,
    },
    body,
  })

beforeEach(() => {
  s3Mock.reset()
  ddbMock.reset()
  s3Mock.on(PutObjectCommand).resolves({})
  ddbMock.on(PutCommand).resolves({})
  ddbMock.on(GetCommand).resolves({})
  ddbMock.on(UpdateCommand).resolves({})
  ddbMock.on(DeleteCommand).resolves({})
})

describe('POST /v1/produce — golden v0.1.0 payloads (PRD §5.4, acceptance §5.8)', () => {
  it('accepts the legacy note fixture: 202, ledger conditional put, one kafka batch', async () => {
    const { deps, sent } = makeDeps()
    const handler = createProduceHandler(deps)
    const body = multipartBody(boundary, [{ name: 'event', data: readFixture('legacy-note.json') }])
    const result = await handler(post(body))

    expect(result.statusCode).toBe(202)
    const responseBody = parseBody(result) as { eventId: string; duplicate: boolean; seq: string }
    expect(responseBody).toMatchObject({
      eventId: 'e3b7a0f2-8c4d-4e5a-9b1c-2d3e4f5a6b7c',
      duplicate: false,
    })
    // the receipt seq is echoed so consumers (responder inbox rows) can key on it
    expect(isSeq(responseBody.seq)).toBe(true)

    const puts = ddbMock.commandCalls(PutCommand)
    const eventPut = puts.find((c) => (c.args[0].input.Item?.pk as string)?.startsWith('EV#'))
    expect(eventPut).toBeDefined()
    expect(eventPut!.args[0].input.ConditionExpression).toMatch(/attribute_not_exists/)
    expect(eventPut!.args[0].input.Item).toMatchObject({
      pk: 'EV#e3b7a0f2-8c4d-4e5a-9b1c-2d3e4f5a6b7c',
      status: 'received',
      type: 'note',
    })

    expect(sent).toHaveLength(1)
    const envelope = sent[0]![0]!
    expect(envelope.type).toBe('note')
    expect(isSeq(envelope.seq!)).toBe(true)
    expect(envelope.seq).toBe(responseBody.seq)
    expect(envelope.receivedAt).toBe('2026-07-02T09:00:00.000Z')
  })

  it('stores the legacy photo blob to S3 and stamps meta.s3Key', async () => {
    const { deps, sent } = makeDeps()
    const handler = createProduceHandler(deps)
    const jpeg = Buffer.alloc(1024, 0xd8)
    const body = multipartBody(boundary, [
      { name: 'event', data: readFixture('legacy-photo.json') },
      {
        name: 'blob',
        data: jpeg,
        filename: '5B6C7D8E-9F0A-4B1C-8D2E-3F4A5B6C7D8E.jpg',
        contentType: 'image/jpeg',
      },
    ])
    const result = await handler(post(body))
    expect(result.statusCode).toBe(202)

    const s3Puts = s3Mock.commandCalls(PutObjectCommand)
    expect(s3Puts).toHaveLength(1)
    expect(s3Puts[0]!.args[0].input).toMatchObject({
      Bucket: 'wos-assets',
      Key: 'assets/1f2e3d4c-5b6a-4978-8695-a4b3c2d1e0f9/attachment.jpg',
      ContentType: 'image/jpeg',
    })
    const envelope = sent[0]![0]!
    expect(envelope.meta.s3Key).toBe('assets/1f2e3d4c-5b6a-4978-8695-a4b3c2d1e0f9/attachment.jpg')
    expect(envelope.meta.mime).toBe('image/jpeg')
  })

  it('stamps legacy events with the ledger active trip', async () => {
    ddbMock
      .on(GetCommand, { TableName: 'wos-ledger', Key: { pk: 'ACTIVE', sk: 'TRIP' } })
      .resolves({ Item: { tripId: 'trip-active-1' } })
    const { deps, sent } = makeDeps()
    const handler = createProduceHandler(deps)
    const body = multipartBody(boundary, [
      { name: 'event', data: readFixture('legacy-location.json') },
    ])
    await handler(post(body))
    expect(sent[0]![0]!.tripId).toBe('trip-active-1')
  })
})

describe('idempotency (PRD §5.4 step 4) + produce-repair', () => {
  const conditionalFailure = () =>
    Object.assign(new Error('The conditional request failed'), {
      name: 'ConditionalCheckFailedException',
    })

  it('true duplicate POST (already produced) → 202 {duplicate:true} with the ORIGINAL seq, zero kafka records', async () => {
    ddbMock.on(PutCommand).callsFake((input) => {
      if ((input.Item?.pk as string)?.startsWith('EV#')) throw conditionalFailure()
      return {}
    })
    ddbMock
      .on(GetCommand, {
        TableName: 'wos-ledger',
        Key: { pk: 'EV#e3b7a0f2-8c4d-4e5a-9b1c-2d3e4f5a6b7c', sk: 'META' },
      })
      .resolves({ Item: { status: 'produced', seq: '01ARZ3NDEKTSV4RRFFQ69G5FAV' } })
    const { deps, sent } = makeDeps()
    const handler = createProduceHandler(deps)
    const body = multipartBody(boundary, [{ name: 'event', data: readFixture('legacy-note.json') }])
    const result = await handler(post(body))
    expect(result.statusCode).toBe(202)
    // the ledger's seq, not a fresh one: retriers key idempotent writes on it
    expect(parseBody(result)).toMatchObject({ duplicate: true, seq: '01ARZ3NDEKTSV4RRFFQ69G5FAV' })
    expect(sent).toHaveLength(0)
  })

  it('retry after a crash between ledger put and kafka send RE-PRODUCES with the original seq', async () => {
    // the first attempt ledgered the event (status 'received') but never sent it
    ddbMock.on(PutCommand).callsFake((input) => {
      if ((input.Item?.pk as string)?.startsWith('EV#')) throw conditionalFailure()
      return {}
    })
    ddbMock
      .on(GetCommand, {
        TableName: 'wos-ledger',
        Key: { pk: 'EV#e3b7a0f2-8c4d-4e5a-9b1c-2d3e4f5a6b7c', sk: 'META' },
      })
      .resolves({
        Item: {
          status: 'received',
          seq: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
          receivedAt: '2026-07-02T08:59:00.000Z',
        },
      })
    const { deps, sent } = makeDeps()
    const handler = createProduceHandler(deps)
    const body = multipartBody(boundary, [{ name: 'event', data: readFixture('legacy-note.json') }])
    const result = await handler(post(body))
    expect(result.statusCode).toBe(202)
    expect(parseBody(result)).toMatchObject({ duplicate: true, seq: '01ARZ3NDEKTSV4RRFFQ69G5FAV' })
    // the event is NOT lost: it reaches the bus with its original identifiers
    expect(sent).toHaveLength(1)
    expect(sent[0]![0]!.seq).toBe('01ARZ3NDEKTSV4RRFFQ69G5FAV')
    expect(sent[0]![0]!.receivedAt).toBe('2026-07-02T08:59:00.000Z')
    // and the repair is sealed
    const produced = ddbMock
      .commandCalls(UpdateCommand)
      .some(
        (c) =>
          c.args[0].input.Key?.pk === 'EV#e3b7a0f2-8c4d-4e5a-9b1c-2d3e4f5a6b7c' &&
          c.args[0].input.ExpressionAttributeValues?.[':produced'] === 'produced',
      )
    expect(produced).toBe(true)
  })

  it('marks fresh events produced after the send', async () => {
    const { deps } = makeDeps()
    const handler = createProduceHandler(deps)
    const body = multipartBody(boundary, [{ name: 'event', data: readFixture('legacy-note.json') }])
    await handler(post(body))
    const produced = ddbMock
      .commandCalls(UpdateCommand)
      .some((c) => c.args[0].input.ExpressionAttributeValues?.[':produced'] === 'produced')
    expect(produced).toBe(true)
  })
})

describe('canonical envelopes and attachments', () => {
  const canonical: Envelope = {
    schema: 1,
    eventId: '0197d2a6-aaaa-4bbb-8ccc-ddddeeeeffff',
    type: 'photo',
    createdAt: '2026-07-04T16:00:00.000Z',
    tzOffsetMin: -420,
    tripId: 'trip-7',
    streamSessionId: null,
    text: 'golden gate',
    meta: { width: 100, height: 100 },
  }

  it('accepts an `attachment` part for canonical envelopes', async () => {
    const { deps, sent } = makeDeps()
    const handler = createProduceHandler(deps)
    const body = multipartBody(boundary, [
      { name: 'event', data: JSON.stringify(canonical) },
      { name: 'attachment', data: Buffer.alloc(64, 1), filename: 'p.jpg', contentType: 'image/jpeg' },
    ])
    const result = await handler(post(body))
    expect(result.statusCode).toBe(202)
    expect(sent[0]![0]!.meta.s3Key).toBe(`assets/${canonical.eventId}/attachment.jpg`)
  })

  it('413s an oversized attachment with an actionable message, before S3', async () => {
    const { deps, sent } = makeDeps()
    const handler = createProduceHandler(deps)
    const body = multipartBody(boundary, [
      { name: 'event', data: JSON.stringify(canonical) },
      {
        name: 'attachment',
        data: Buffer.alloc(4 * 1024 * 1024 + 1, 1),
        filename: 'big.jpg',
        contentType: 'image/jpeg',
      },
    ])
    const result = await handler(post(body))
    expect(result.statusCode).toBe(413)
    expect(parseBody(result).error).toMatch(/4 MB/)
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0)
    expect(sent).toHaveLength(0)
  })
})

describe('batch mode (`events` part, PRD §3.1/§5.4)', () => {
  const envelopeN = (n: number): Envelope => ({
    schema: 1,
    eventId: `0197d2a6-aaaa-4bbb-8ccc-00000000000${n}`,
    type: 'location_stream',
    createdAt: `2026-07-04T16:00:0${n}.000Z`,
    tzOffsetMin: -420,
    tripId: 'trip-7',
    streamSessionId: 'sess-1',
    text: null,
    meta: { lat: 37.7 + n / 1000, lon: -122.4 },
  })

  it('accepts a batch and reports accepted/duplicates (produced duplicates stay off the bus)', async () => {
    let calls = 0
    ddbMock.on(PutCommand).callsFake((input) => {
      if (!(input.Item?.pk as string)?.startsWith('EV#')) return {}
      calls += 1
      if (calls === 2) {
        throw Object.assign(new Error('The conditional request failed'), {
          name: 'ConditionalCheckFailedException',
        })
      }
      return {}
    })
    ddbMock
      .on(GetCommand, {
        TableName: 'wos-ledger',
        Key: { pk: `EV#${envelopeN(2).eventId}`, sk: 'META' },
      })
      .resolves({ Item: { status: 'produced' } })
    const { deps, sent } = makeDeps()
    const handler = createProduceHandler(deps)
    const body = multipartBody(boundary, [
      { name: 'events', data: JSON.stringify([envelopeN(1), envelopeN(2), envelopeN(3)]) },
    ])
    const result = await handler(post(body))
    expect(result.statusCode).toBe(202)
    expect(parseBody(result)).toEqual({ accepted: 2, duplicates: 1 })
    expect(sent).toHaveLength(1)
    expect(sent[0]!.map((e) => e.eventId)).toEqual([envelopeN(1).eventId, envelopeN(3).eventId])
  })

  it('a batch retry after a crashed send re-produces every unconfirmed event', async () => {
    ddbMock.on(PutCommand).callsFake((input) => {
      if ((input.Item?.pk as string)?.startsWith('EV#')) {
        throw Object.assign(new Error('The conditional request failed'), {
          name: 'ConditionalCheckFailedException',
        })
      }
      return {}
    })
    ddbMock.on(GetCommand).resolves({ Item: { status: 'received' } })
    const { deps, sent } = makeDeps()
    const handler = createProduceHandler(deps)
    const body = multipartBody(boundary, [
      { name: 'events', data: JSON.stringify([envelopeN(1), envelopeN(2)]) },
    ])
    const result = await handler(post(body))
    expect(parseBody(result)).toEqual({ accepted: 0, duplicates: 2 })
    expect(sent[0]!.map((e) => e.eventId)).toEqual([envelopeN(1).eventId, envelopeN(2).eventId])
  })

  it('rejects attachments in batch mode', async () => {
    const { deps } = makeDeps()
    const handler = createProduceHandler(deps)
    const body = multipartBody(boundary, [
      { name: 'events', data: JSON.stringify([envelopeN(1)]) },
      { name: 'attachment', data: Buffer.alloc(8), filename: 'x.jpg', contentType: 'image/jpeg' },
    ])
    const result = await handler(post(body))
    expect(result.statusCode).toBe(400)
    expect(parseBody(result).error).toMatch(/batch/i)
  })
})

describe('trip lifecycle side effects on the ledger', () => {
  const tripStart: Envelope = {
    schema: 1,
    eventId: '0197d2a6-1111-4bbb-8ccc-ddddeeee0001',
    type: 'trip_start',
    createdAt: '2026-07-04T16:00:00.000Z',
    tzOffsetMin: -420,
    tripId: 'trip-9',
    streamSessionId: null,
    text: 'SF · Jul 2026',
    meta: {},
  }

  it('trip_start writes TRIP state and the ACTIVE pointer', async () => {
    const { deps } = makeDeps()
    const handler = createProduceHandler(deps)
    const body = multipartBody(boundary, [{ name: 'event', data: JSON.stringify(tripStart) }])
    await handler(post(body))
    const update = ddbMock
      .commandCalls(UpdateCommand)
      .map((c) => c.args[0].input)
      .find((input) => input.Key?.pk === 'TRIP#trip-9')
    expect(update?.ExpressionAttributeValues).toMatchObject({ ':status': 'live' })
    const puts = ddbMock.commandCalls(PutCommand).map((c) => c.args[0].input)
    expect(puts.some((p) => p.Item?.pk === 'ACTIVE' && p.Item?.tripId === 'trip-9')).toBe(true)
  })

  it('trip_end archives the trip and clears the ACTIVE pointer', async () => {
    ddbMock
      .on(GetCommand, { TableName: 'wos-ledger', Key: { pk: 'ACTIVE', sk: 'TRIP' } })
      .resolves({ Item: { tripId: 'trip-9' } })
    const { deps } = makeDeps()
    const handler = createProduceHandler(deps)
    const tripEnd = { ...tripStart, type: 'trip_end' as const, eventId: '0197d2a6-1111-4bbb-8ccc-ddddeeee0002' }
    const body = multipartBody(boundary, [{ name: 'event', data: JSON.stringify(tripEnd) }])
    await handler(post(body))
    expect(
      ddbMock
        .commandCalls(UpdateCommand)
        .some((c) => c.args[0].input.Key?.pk === 'TRIP#trip-9'),
    ).toBe(true)
    expect(
      ddbMock.commandCalls(DeleteCommand).some((c) => c.args[0].input.Key?.pk === 'ACTIVE'),
    ).toBe(true)
  })
})

describe('auth (PRD §5.4 step 1: only owner produces)', () => {
  it('401s a missing token', async () => {
    const { deps } = makeDeps()
    const handler = createProduceHandler(deps)
    const body = multipartBody(boundary, [{ name: 'event', data: readFixture('legacy-note.json') }])
    const result = await handler(post(body, null))
    expect(result.statusCode).toBe(401)
    expect(parseBody(result).error).toMatch(/token/i)
  })

  it('403s a friend token', async () => {
    const { deps } = makeDeps()
    const handler = createProduceHandler(deps)
    const body = multipartBody(boundary, [{ name: 'event', data: readFixture('legacy-note.json') }])
    const result = await handler(post(body, FRIEND))
    expect(result.statusCode).toBe(403)
    expect(parseBody(result).error).toMatch(/owner/i)
  })
})

describe('malformed requests → actionable 4xx (rendered verbatim in the app)', () => {
  it('400s non-multipart bodies', async () => {
    const { deps } = makeDeps()
    const handler = createProduceHandler(deps)
    const result = await handler(
      apiEvent({
        headers: { 'content-type': 'application/json', authorization: `Bearer ${OWNER}` },
        body: '{}',
      }),
    )
    expect(result.statusCode).toBe(400)
    expect(parseBody(result).error).toMatch(/multipart/i)
  })

  it('400s a missing event part', async () => {
    const { deps } = makeDeps()
    const handler = createProduceHandler(deps)
    const body = multipartBody(boundary, [{ name: 'unrelated', data: 'x' }])
    const result = await handler(post(body))
    expect(result.statusCode).toBe(400)
    expect(parseBody(result).error).toMatch(/event/)
  })

  it('400s invalid envelope JSON with the zod summary', async () => {
    const { deps } = makeDeps()
    const handler = createProduceHandler(deps)
    const body = multipartBody(boundary, [{ name: 'event', data: '{"type":"teleport"}' }])
    const result = await handler(post(body))
    expect(result.statusCode).toBe(400)
    expect(typeof parseBody(result).error).toBe('string')
  })
})
