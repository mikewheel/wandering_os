import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  NoSuchKey,
  NotFound,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import {
  DynamoDBDocumentClient,
  PutCommand,
  GetCommand,
  UpdateCommand,
  DeleteCommand,
} from '@aws-sdk/lib-dynamodb'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  hashToken,
  isSeq,
  messageKeyFor,
  type CanonicalType,
  type Envelope,
  type TokenEntry,
} from '@wos/shared'
import { createProduceHandler, type ProduceDeps } from '../src/produce.js'
import { apiEvent, multipartBody, parseBody, readFixture } from './helpers.js'
import { REQUEST_ID_HEADER, childLogger, createLogger, mintToken } from '@wos/shared'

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

  it('finds the row that an overlapping request has only just written', async () => {
    ddbMock.on(PutCommand).callsFake((input) => {
      if ((input.Item?.pk as string)?.startsWith('EV#')) throw conditionalFailure()
      return {}
    })
    // a replica that lags behind answers a read without ConsistentRead
    ddbMock.on(GetCommand).callsFake((input) =>
      input.ConsistentRead ? { Item: { status: 'produced', seq: '01ARZ3NDEKTSV4RRFFQ69G5FAV' } } : {},
    )
    const { deps, sent } = makeDeps()
    const body = multipartBody(boundary, [{ name: 'event', data: readFixture('legacy-note.json') }])
    const result = await createProduceHandler(deps)(post(body))
    expect(parseBody(result)).toMatchObject({ duplicate: true, seq: '01ARZ3NDEKTSV4RRFFQ69G5FAV' })
    expect(sent).toHaveLength(0)
  })

  describe('a v0.1.0 event repeated after another trip became the active one', () => {
    const EVENT_ID = 'e3b7a0f2-8c4d-4e5a-9b1c-2d3e4f5a6b7c'
    const repeatOf = async (row: Record<string, unknown>) => {
      ddbMock.on(PutCommand).callsFake((input) => {
        if ((input.Item?.pk as string)?.startsWith('EV#')) throw conditionalFailure()
        return {}
      })
      ddbMock.on(GetCommand, { TableName: 'wos-ledger', Key: { pk: 'ACTIVE', sk: 'TRIP' } }).resolves({ Item: { tripId: 'trip-b' } })
      ddbMock
        .on(GetCommand, { TableName: 'wos-ledger', Key: { pk: `EV#${EVENT_ID}`, sk: 'META' } })
        .resolves({ Item: { status: 'received', seq: '01ARZ3NDEKTSV4RRFFQ69G5FAV', ...row } })
      const { deps, sent } = makeDeps()
      const body = multipartBody(boundary, [{ name: 'event', data: readFixture('legacy-note.json') }])
      expect((await createProduceHandler(deps)(post(body))).statusCode).toBe(202)
      return sent[0]![0]!.tripId
    }

    // a delete is filed under the trip in the ledger row, so the event has to be sent under it too
    it('is sent under the trip of its first attempt', async () => {
      expect(await repeatOf({ tripId: 'trip-a' })).toBe('trip-a')
    })

    it('stays outside every trip when no trip was active then', async () => {
      expect(await repeatOf({ tripId: null })).toBeNull()
    })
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

  it('stores, sends and answers an event sent under an upper-case id in lower case', async () => {
    const { deps, sent } = makeDeps()
    const { eventId } = canonical
    const body = multipartBody(boundary, [
      { name: 'event', data: JSON.stringify({ ...canonical, eventId: eventId.toUpperCase() }) },
      { name: 'attachment', data: Buffer.alloc(64, 1), filename: 'x.jpg', contentType: 'image/jpeg' },
    ])
    const result = await createProduceHandler(deps)(post(body))

    expect(parseBody(result)).toMatchObject({ eventId, duplicate: false })
    const s3Key = `assets/${eventId}/attachment.jpg`
    expect(s3Mock.commandCalls(PutObjectCommand)[0]!.args[0].input.Key).toBe(s3Key)
    expect(ddbMock.commandCalls(PutCommand)[0]!.args[0].input.Item).toMatchObject({ pk: `EV#${eventId}`, eventId, s3Key })
    expect(sent[0]![0]).toMatchObject({ eventId, meta: { s3Key } })
  })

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

  it('the 413 keeps the phrase "4 MB cap" and names the route for larger files', async () => {
    const { deps } = makeDeps()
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
    expect(parseBody(result).error).toBe(
      'attachment exceeds the 4 MB cap for inline uploads — send larger files through POST /v1/uploads (needs a current app build), or send Optimized media',
    )
  })

  it('accepts a file part of exactly 4 MiB', async () => {
    const { deps, sent } = makeDeps()
    const handler = createProduceHandler(deps)
    const body = multipartBody(boundary, [
      { name: 'event', data: JSON.stringify(canonical) },
      {
        name: 'attachment',
        data: Buffer.alloc(4 * 1024 * 1024, 1),
        filename: 'p.jpg',
        contentType: 'image/jpeg',
      },
    ])
    const result = await handler(post(body))
    expect(result.statusCode).toBe(202)
    expect(sent[0]![0]!.meta.bytes).toBe(4 * 1024 * 1024)
  })
})

describe('attachments uploaded ahead through /v1/uploads (`attachment.uploadKey`)', () => {
  const EVENT_ID = '7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f'
  const STAGED = `uploads/${EVENT_ID}/attachment.mp4`
  const FINAL = `assets/${EVENT_ID}/attachment.mp4`
  const BYTES = 48_211_234

  const video: Envelope = {
    schema: 1,
    eventId: EVENT_ID,
    type: 'video',
    createdAt: '2026-12-22T08:10:00.000Z',
    tzOffsetMin: -300,
    tripId: 'trip-7',
    streamSessionId: null,
    text: 'Harbor at dusk',
    meta: { durationSeconds: 21.4 },
  }

  const referenced = (uploadKey: unknown = STAGED, event: Envelope = video) =>
    multipartBody(boundary, [
      { name: 'event', data: JSON.stringify({ ...event, attachment: { uploadKey } }) },
    ])

  const missing = () => new NotFound({ message: 'UnknownError', $metadata: { httpStatusCode: 404 } })
  const stored = { ContentLength: BYTES, ContentType: 'video/mp4' }
  const eventPuts = () =>
    ddbMock
      .commandCalls(PutCommand)
      .map((call) => call.args[0].input.Item)
      .filter((item) => (item?.pk as string)?.startsWith('EV#'))

  beforeEach(() => {
    // the bucket holds one file, the staged upload; every other key is empty
    s3Mock.on(HeadObjectCommand).rejects(missing())
    s3Mock.on(HeadObjectCommand, { Bucket: 'wos-assets', Key: STAGED }).resolves(stored)
    s3Mock.on(CopyObjectCommand).resolves({})
    s3Mock.on(DeleteObjectCommand).resolves({})
  })

  it('moves the staged upload to assets/<eventId>/attachment.<ext> and stamps meta as the inline path does', async () => {
    const { deps, sent } = makeDeps()
    const result = await createProduceHandler(deps)(post(referenced()))

    expect(result.statusCode).toBe(202)
    expect(parseBody(result)).toMatchObject({ eventId: EVENT_ID, duplicate: false })

    const copies = s3Mock.commandCalls(CopyObjectCommand)
    expect(copies).toHaveLength(1)
    expect(copies[0]!.args[0].input).toEqual({
      Bucket: 'wos-assets',
      Key: FINAL,
      CopySource: `wos-assets/${STAGED}`,
      AnnotationDirective: 'EXCLUDE',
    })
    const deletes = s3Mock.commandCalls(DeleteObjectCommand)
    expect(deletes).toHaveLength(1)
    expect(deletes[0]!.args[0].input).toEqual({ Bucket: 'wos-assets', Key: STAGED })
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0)

    expect(sent).toHaveLength(1)
    const envelope = sent[0]![0]!
    expect(envelope.meta).toEqual({
      durationSeconds: 21.4,
      s3Key: FINAL,
      mime: 'video/mp4',
      bytes: BYTES,
    })
    // the reference is a request detail: it reaches neither Kafka nor the archive
    expect(envelope).not.toHaveProperty('attachment')
    expect(eventPuts()).toHaveLength(1)
    expect(eventPuts()[0]).toMatchObject({ pk: `EV#${EVENT_ID}`, s3Key: FINAL })
  })

  it('copies before it deletes, and deletes before the ledger row is written', async () => {
    const order: string[] = []
    s3Mock.on(CopyObjectCommand).callsFake(() => {
      order.push('copy')
      return {}
    })
    s3Mock.on(DeleteObjectCommand).callsFake(() => {
      order.push('delete')
      return {}
    })
    ddbMock.on(PutCommand).callsFake(() => {
      order.push('ledger')
      return {}
    })
    const { deps } = makeDeps()
    await createProduceHandler(deps)(post(referenced()))
    expect(order.slice(0, 3)).toEqual(['copy', 'delete', 'ledger'])
  })

  it('a retry after the move uses the file at its permanent key, copies nothing and deletes at the upload key', async () => {
    s3Mock.on(HeadObjectCommand, { Bucket: 'wos-assets', Key: STAGED }).rejects(missing())
    s3Mock.on(HeadObjectCommand, { Bucket: 'wos-assets', Key: FINAL }).resolves(stored)
    const { deps, sent } = makeDeps()
    const result = await createProduceHandler(deps)(post(referenced()))

    expect(result.statusCode).toBe(202)
    // S3 answers a delete of an absent key with 204, so the request stays cheap
    expect(s3Mock.calls().map((call) => call.args[0].input)).toEqual([
      { Bucket: 'wos-assets', Key: FINAL },
      { Bucket: 'wos-assets', Key: STAGED },
    ])
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(1)
    expect(sent[0]![0]!.meta).toMatchObject({ s3Key: FINAL, mime: 'video/mp4', bytes: BYTES })
    expect(eventPuts()[0]).toMatchObject({ s3Key: FINAL })
  })

  it.each([
    ['a copy whose delete never ran', BYTES],
    ['a second upload after the file was attached', BYTES - 1],
  ])(
    'keeps the file at the permanent key and deletes the staged one left by %s',
    async (_label, stagedBytes) => {
      s3Mock
        .on(HeadObjectCommand, { Bucket: 'wos-assets', Key: STAGED })
        .resolves({ ContentLength: stagedBytes, ContentType: 'video/mp4' })
      s3Mock.on(HeadObjectCommand, { Bucket: 'wos-assets', Key: FINAL }).resolves(stored)
      const { deps, sent } = makeDeps()
      const result = await createProduceHandler(deps)(post(referenced()))

      expect(result.statusCode).toBe(202)
      expect(s3Mock.commandCalls(CopyObjectCommand)).toHaveLength(0)
      const deletes = s3Mock.commandCalls(DeleteObjectCommand)
      expect(deletes).toHaveLength(1)
      expect(deletes[0]!.args[0].input).toEqual({ Bucket: 'wos-assets', Key: STAGED })
      // the bucket ends as a first attempt leaves it: the file at its permanent key only
      expect(sent[0]![0]!.meta).toMatchObject({ s3Key: FINAL, mime: 'video/mp4', bytes: BYTES })
      expect(eventPuts()[0]).toMatchObject({ s3Key: FINAL })
    },
  )

  it('a retry still answers 202 when the staged copy it finds cannot be deleted', async () => {
    s3Mock.on(HeadObjectCommand, { Bucket: 'wos-assets', Key: FINAL }).resolves(stored)
    s3Mock.on(DeleteObjectCommand).rejects(new Error('AccessDenied'))
    const { deps, sent } = makeDeps()
    const result = await createProduceHandler(deps)(post(referenced()))

    expect(result.statusCode).toBe(202)
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(1)
    expect(sent[0]![0]!.meta).toMatchObject({ s3Key: FINAL, mime: 'video/mp4', bytes: BYTES })
  })

  it('409s with code upload_missing when the file is at neither key, before the ledger put', async () => {
    s3Mock.on(HeadObjectCommand, { Bucket: 'wos-assets', Key: STAGED }).rejects(missing())
    const { deps, sent } = makeDeps()
    const result = await createProduceHandler(deps)(post(referenced()))

    expect(result.statusCode).toBe(409)
    expect(parseBody(result)).toEqual({
      error: 'attachment upload not found — ask /v1/uploads for a new link and upload it again',
      code: 'upload_missing',
    })
    expect(s3Mock.commandCalls(CopyObjectCommand)).toHaveLength(0)
    expect(eventPuts()).toHaveLength(0)
    expect(sent).toHaveLength(0)
  })

  it.each([
    ['names another event', 'uploads/0197d2a6-aaaa-4bbb-8ccc-ddddeeeeffff/attachment.mp4'],
    ['is outside uploads/', FINAL],
    ['names an accepted attachment of another event', 'assets/0197d2a6-aaaa-4bbb-8ccc-ddddeeeeffff/attachment.jpg'],
    ['has an extension outside the list', `uploads/${EVENT_ID}/attachment.exe`],
    ['has no extension', `uploads/${EVENT_ID}/attachment.`],
    ['has another file name', `uploads/${EVENT_ID}/video.mp4`],
    ['climbs out of the event folder', `uploads/${EVENT_ID}/../${EVENT_ID}/attachment.mp4`],
    ['nests a folder under the event', `uploads/${EVENT_ID}/attachment.mp4/attachment.mp4`],
    ['spells the event id in another case', `uploads/${EVENT_ID.toUpperCase()}/attachment.mp4`],
    ['is the Object prototype member name', `uploads/${EVENT_ID}/attachment.constructor`],
  ])('400s an uploadKey that %s, with no S3 call', async (_label, uploadKey) => {
    const { deps, sent } = makeDeps()
    const result = await createProduceHandler(deps)(post(referenced(uploadKey)))

    expect(result.statusCode).toBe(400)
    expect(parseBody(result).error).toBe('attachment.uploadKey does not belong to this event')
    expect(s3Mock.calls()).toHaveLength(0)
    expect(eventPuts()).toHaveLength(0)
    expect(sent).toHaveLength(0)
  })

  it.each([
    ['a number', 7],
    ['an empty string', ''],
  ])('400s an uploadKey that is %s', async (_label, uploadKey) => {
    const { deps } = makeDeps()
    const result = await createProduceHandler(deps)(post(referenced(uploadKey)))
    expect(result.statusCode).toBe(400)
    expect(parseBody(result).error).toMatch(/^invalid envelope: attachment\.uploadKey/)
    expect(s3Mock.calls()).toHaveLength(0)
  })

  it('400s a request that carries both a file part and a reference', async () => {
    const { deps, sent } = makeDeps()
    const body = multipartBody(boundary, [
      { name: 'event', data: JSON.stringify({ ...video, attachment: { uploadKey: STAGED } }) },
      { name: 'attachment', data: Buffer.alloc(64, 1), filename: 'v.mp4', contentType: 'video/mp4' },
    ])
    const result = await createProduceHandler(deps)(post(body))

    expect(result.statusCode).toBe(400)
    expect(parseBody(result).error).toBe(
      'send the attachment as a file part or as attachment.uploadKey, not both',
    )
    expect(s3Mock.calls()).toHaveLength(0)
    expect(eventPuts()).toHaveLength(0)
    expect(sent).toHaveLength(0)
  })

  it('413s a staged file over the cap for its type and leaves it in place', async () => {
    s3Mock
      .on(HeadObjectCommand, { Bucket: 'wos-assets', Key: STAGED })
      .resolves({ ContentLength: 250 * 1024 * 1024 + 1, ContentType: 'video/mp4' })
    const { deps, sent } = makeDeps()
    const result = await createProduceHandler(deps)(post(referenced()))

    expect(result.statusCode).toBe(413)
    expect(parseBody(result).error).toMatch(/^attachment is 250\.1 MB — the cap is 250 MB/)
    expect(s3Mock.commandCalls(CopyObjectCommand)).toHaveLength(0)
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(0)
    expect(eventPuts()).toHaveLength(0)
    expect(sent).toHaveLength(0)
  })

  it('415s a staged file of a type outside the list', async () => {
    s3Mock
      .on(HeadObjectCommand, { Bucket: 'wos-assets', Key: STAGED })
      .resolves({ ContentLength: 1000, ContentType: 'video/webm' })
    const { deps, sent } = makeDeps()
    const result = await createProduceHandler(deps)(post(referenced()))

    expect(result.statusCode).toBe(415)
    expect(parseBody(result).error).toMatch(/^content type video\/webm is not accepted/)
    expect(s3Mock.commandCalls(CopyObjectCommand)).toHaveLength(0)
    expect(sent).toHaveLength(0)
  })

  it('415s a staged file whose type does not match the extension of its key', async () => {
    s3Mock
      .on(HeadObjectCommand, { Bucket: 'wos-assets', Key: STAGED })
      .resolves({ ContentLength: 1000, ContentType: 'image/jpeg' })
    const { deps, sent } = makeDeps()
    const result = await createProduceHandler(deps)(post(referenced()))

    expect(result.statusCode).toBe(415)
    expect(parseBody(result).error).toBe(
      `uploaded file is image/jpeg, which does not match ${STAGED} — ask /v1/uploads for a new link and upload it again`,
    )
    expect(s3Mock.commandCalls(CopyObjectCommand)).toHaveLength(0)
    expect(sent).toHaveLength(0)
  })

  it('applies the image cap to a staged photo', async () => {
    const photoKey = `uploads/${EVENT_ID}/attachment.heic`
    s3Mock
      .on(HeadObjectCommand, { Bucket: 'wos-assets', Key: photoKey })
      .resolves({ ContentLength: 50 * 1024 * 1024 + 1, ContentType: 'image/heic' })
    const { deps } = makeDeps()
    const result = await createProduceHandler(deps)(
      post(referenced(photoKey, { ...video, type: 'photo' })),
    )
    expect(result.statusCode).toBe(413)
    expect(parseBody(result).error).toMatch(/the cap is 50 MB/)
  })

  it('a second post of an accepted event echoes the original seq and produces nothing', async () => {
    s3Mock.on(HeadObjectCommand, { Bucket: 'wos-assets', Key: STAGED }).rejects(missing())
    s3Mock.on(HeadObjectCommand, { Bucket: 'wos-assets', Key: FINAL }).resolves(stored)
    ddbMock.on(PutCommand).callsFake((input) => {
      if ((input.Item?.pk as string)?.startsWith('EV#')) {
        throw Object.assign(new Error('The conditional request failed'), {
          name: 'ConditionalCheckFailedException',
        })
      }
      return {}
    })
    ddbMock
      .on(GetCommand, { TableName: 'wos-ledger', Key: { pk: `EV#${EVENT_ID}`, sk: 'META' } })
      .resolves({ Item: { status: 'produced', seq: '01ARZ3NDEKTSV4RRFFQ69G5FAV' } })
    const { deps, sent } = makeDeps()
    const result = await createProduceHandler(deps)(post(referenced()))

    expect(result.statusCode).toBe(202)
    expect(parseBody(result)).toEqual({
      eventId: EVENT_ID,
      duplicate: true,
      seq: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
    })
    expect(s3Mock.commandCalls(CopyObjectCommand)).toHaveLength(0)
    expect(sent).toHaveLength(0)
  })

  it('a second post still moves a file staged for an event the ledger already holds', async () => {
    ddbMock.on(PutCommand).callsFake((input) => {
      if ((input.Item?.pk as string)?.startsWith('EV#')) {
        throw Object.assign(new Error('The conditional request failed'), {
          name: 'ConditionalCheckFailedException',
        })
      }
      return {}
    })
    ddbMock
      .on(GetCommand, { TableName: 'wos-ledger', Key: { pk: `EV#${EVENT_ID}`, sk: 'META' } })
      .resolves({ Item: { status: 'produced', seq: '01ARZ3NDEKTSV4RRFFQ69G5FAV' } })
    const { deps, sent } = makeDeps()
    const result = await createProduceHandler(deps)(post(referenced()))

    expect(result.statusCode).toBe(202)
    expect(parseBody(result)).toMatchObject({ duplicate: true, seq: '01ARZ3NDEKTSV4RRFFQ69G5FAV' })
    expect(s3Mock.commandCalls(CopyObjectCommand)).toHaveLength(1)
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(1)
    expect(sent).toHaveLength(0)
  })

  it('a retry of an event the ledger holds as unproduced sends it with the same attachment', async () => {
    s3Mock.on(HeadObjectCommand, { Bucket: 'wos-assets', Key: STAGED }).rejects(missing())
    s3Mock.on(HeadObjectCommand, { Bucket: 'wos-assets', Key: FINAL }).resolves(stored)
    ddbMock.on(PutCommand).callsFake((input) => {
      if ((input.Item?.pk as string)?.startsWith('EV#')) {
        throw Object.assign(new Error('The conditional request failed'), {
          name: 'ConditionalCheckFailedException',
        })
      }
      return {}
    })
    ddbMock
      .on(GetCommand, { TableName: 'wos-ledger', Key: { pk: `EV#${EVENT_ID}`, sk: 'META' } })
      .resolves({
        Item: {
          status: 'received',
          seq: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
          receivedAt: '2026-12-22T08:11:00.000Z',
        },
      })
    const { deps, sent } = makeDeps()
    const result = await createProduceHandler(deps)(post(referenced()))

    expect(result.statusCode).toBe(202)
    expect(sent).toHaveLength(1)
    expect(sent[0]![0]!).toMatchObject({
      seq: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
      receivedAt: '2026-12-22T08:11:00.000Z',
      meta: { durationSeconds: 21.4, s3Key: FINAL, mime: 'video/mp4', bytes: BYTES },
    })
  })

  it('still answers 202 when the staged copy cannot be deleted', async () => {
    s3Mock.on(DeleteObjectCommand).rejects(new Error('AccessDenied'))
    const { deps, sent } = makeDeps()
    const result = await createProduceHandler(deps)(post(referenced()))

    expect(result.statusCode).toBe(202)
    expect(sent[0]![0]!.meta.s3Key).toBe(FINAL)
  })

  it('uses the permanent copy when another request moves the file between the check and the copy', async () => {
    let finalChecks = 0
    s3Mock.on(HeadObjectCommand, { Bucket: 'wos-assets', Key: FINAL }).callsFake(() => {
      finalChecks += 1
      if (finalChecks === 1) throw missing()
      return stored
    })
    s3Mock.on(CopyObjectCommand).rejects(
      new NoSuchKey({
        message: 'The specified key does not exist.',
        $metadata: { httpStatusCode: 404 },
      }),
    )
    const { deps, sent } = makeDeps()
    const result = await createProduceHandler(deps)(post(referenced()))

    expect(result.statusCode).toBe(202)
    expect(finalChecks).toBe(2)
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(0)
    expect(sent[0]![0]!.meta).toMatchObject({ s3Key: FINAL, mime: 'video/mp4', bytes: BYTES })
  })

  it('uses the permanent copy when another request moves the file between the two checks', async () => {
    // the other request copies and deletes after this one finds no permanent
    // copy and before it looks for the staged one
    let finalChecks = 0
    s3Mock.on(HeadObjectCommand, { Bucket: 'wos-assets', Key: FINAL }).callsFake(() => {
      finalChecks += 1
      if (finalChecks === 1) throw missing()
      return stored
    })
    s3Mock.on(HeadObjectCommand, { Bucket: 'wos-assets', Key: STAGED }).rejects(missing())
    const { deps, sent } = makeDeps()
    const result = await createProduceHandler(deps)(post(referenced()))

    expect(result.statusCode).toBe(202)
    expect(s3Mock.calls().map((call) => call.args[0].input)).toEqual([
      { Bucket: 'wos-assets', Key: FINAL },
      { Bucket: 'wos-assets', Key: STAGED },
      { Bucket: 'wos-assets', Key: FINAL },
    ])
    expect(sent[0]![0]!.meta).toMatchObject({ s3Key: FINAL, mime: 'video/mp4', bytes: BYTES })
    expect(eventPuts()[0]).toMatchObject({ s3Key: FINAL })
  })

  it('409s when the staged file vanishes before the copy and no permanent copy exists', async () => {
    s3Mock.on(CopyObjectCommand).rejects(
      new NoSuchKey({
        message: 'The specified key does not exist.',
        $metadata: { httpStatusCode: 404 },
      }),
    )
    const { deps, sent } = makeDeps()
    const result = await createProduceHandler(deps)(post(referenced()))

    expect(result.statusCode).toBe(409)
    expect(parseBody(result).code).toBe('upload_missing')
    expect(sent).toHaveLength(0)
  })

  it.each([
    ['the check of the staged file', () => s3Mock.on(HeadObjectCommand, { Bucket: 'wos-assets', Key: STAGED })],
    ['the copy', () => s3Mock.on(CopyObjectCommand)],
  ])('500s when %s fails for another reason, with nothing in the ledger', async (_label, stub) => {
    stub().rejects(Object.assign(new Error('Access Denied'), { name: 'AccessDenied' }))
    const { deps, sent } = makeDeps()
    const result = await createProduceHandler(deps)(post(referenced()))

    expect(result.statusCode).toBe(500)
    expect(parseBody(result).error).toMatch(/retry later/)
    expect(eventPuts()).toHaveLength(0)
    expect(sent).toHaveLength(0)
  })

  it('500s when the check of the permanent key fails for another reason, and copies nothing', async () => {
    // S3 answers a HEAD it refuses with 403 and no error code
    s3Mock
      .on(HeadObjectCommand, { Bucket: 'wos-assets', Key: FINAL })
      .rejects(Object.assign(new Error('UnknownError'), { name: 'Unknown' }))
    const { deps, sent } = makeDeps()
    const result = await createProduceHandler(deps)(post(referenced()))

    expect(result.statusCode).toBe(500)
    expect(s3Mock.commandCalls(CopyObjectCommand)).toHaveLength(0)
    expect(eventPuts()).toHaveLength(0)
    expect(sent).toHaveLength(0)
  })

  it('attaches the file of an event that spells its id in upper case', async () => {
    const { deps, sent } = makeDeps()
    const result = await createProduceHandler(deps)(
      post(referenced(STAGED, { ...video, eventId: EVENT_ID.toUpperCase() })),
    )

    expect(result.statusCode).toBe(202)
    expect(parseBody(result).eventId).toBe(EVENT_ID)
    expect(sent[0]![0]).toMatchObject({ eventId: EVENT_ID, meta: { s3Key: FINAL } })
    expect(eventPuts()).toMatchObject([{ pk: `EV#${EVENT_ID}`, s3Key: FINAL }])
  })

  it('reads an object stored without a content type as application/octet-stream', async () => {
    const dumpKey = `uploads/${EVENT_ID}/attachment.bin`
    s3Mock.on(HeadObjectCommand, { Bucket: 'wos-assets', Key: dumpKey }).resolves({})
    const { deps, sent } = makeDeps()
    const result = await createProduceHandler(deps)(
      post(referenced(dumpKey, { ...video, type: 'bluetooth' })),
    )

    expect(result.statusCode).toBe(202)
    expect(sent[0]![0]!.meta).toMatchObject({
      s3Key: `assets/${EVENT_ID}/attachment.bin`,
      mime: 'application/octet-stream',
      bytes: 0,
    })
  })

  it('treats `attachment: null` as no attachment', async () => {
    const { deps, sent } = makeDeps()
    const body = multipartBody(boundary, [
      { name: 'event', data: JSON.stringify({ ...video, attachment: null }) },
    ])
    const result = await createProduceHandler(deps)(post(body))

    expect(result.statusCode).toBe(202)
    expect(s3Mock.calls()).toHaveLength(0)
    expect(sent[0]![0]!.meta).toEqual({ durationSeconds: 21.4 })
  })

  it('ignores an `attachment` member on a v0.1.0 payload', async () => {
    const legacy = { ...JSON.parse(readFixture('legacy-note.json')), attachment: { uploadKey: STAGED } }
    const { deps, sent } = makeDeps()
    const body = multipartBody(boundary, [{ name: 'event', data: JSON.stringify(legacy) }])
    const result = await createProduceHandler(deps)(post(body))

    expect(result.statusCode).toBe(202)
    expect(s3Mock.calls()).toHaveLength(0)
    expect(sent[0]![0]!.meta.s3Key).toBeUndefined()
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
  const batch = (items: unknown[]) =>
    multipartBody(boundary, [{ name: 'events', data: JSON.stringify(items) }])
  const missing = () => new NotFound({ message: 'UnknownError', $metadata: { httpStatusCode: 404 } })
  /** The inputs of every command to DynamoDB that is not a read. */
  const ledgerWrites = (): object[] =>
    ddbMock
      .calls()
      .map((call) => call.args[0])
      .filter((command) => !(command instanceof GetCommand))
      .map((command) => command.input)
  /** The same for DynamoDB and S3 together. */
  const writes = (): object[] => [
    ...ledgerWrites(),
    ...s3Mock
      .calls()
      .map((call) => call.args[0])
      .filter((command) => !(command instanceof HeadObjectCommand))
      .map((command) => command.input),
  ]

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

  it('the refusal of a file part names file parts and the way to attach a file to an item', async () => {
    const { deps } = makeDeps()
    const handler = createProduceHandler(deps)
    const body = multipartBody(boundary, [
      { name: 'events', data: JSON.stringify([envelopeN(1)]) },
      { name: 'attachment', data: Buffer.alloc(8), filename: 'x.jpg', contentType: 'image/jpeg' },
    ])
    const result = await handler(post(body))
    expect(parseBody(result).error).toBe(
      'batch `events` posts cannot carry file parts — upload through /v1/uploads and set attachment.uploadKey on the item',
    )
    expect(s3Mock.calls()).toHaveLength(0)
  })

  describe('items that reference an uploaded file', () => {
    const videoId = envelopeN(2).eventId
    const staged = `uploads/${videoId}/attachment.mov`
    const final = `assets/${videoId}/attachment.mov`
    const videoItem = {
      ...envelopeN(2),
      type: 'video',
      streamSessionId: null,
      attachment: { uploadKey: staged },
    }

    it('resolves the reference of an item and sends the batch in one Kafka call', async () => {
      s3Mock.on(HeadObjectCommand).rejects(
        new NotFound({ message: 'UnknownError', $metadata: { httpStatusCode: 404 } }),
      )
      s3Mock
        .on(HeadObjectCommand, { Bucket: 'wos-assets', Key: staged })
        .resolves({ ContentLength: 9_000_000, ContentType: 'video/quicktime' })
      s3Mock.on(CopyObjectCommand).resolves({})
      s3Mock.on(DeleteObjectCommand).resolves({})
      const { deps, sent } = makeDeps()
      const handler = createProduceHandler(deps)
      const body = multipartBody(boundary, [
        { name: 'events', data: JSON.stringify([envelopeN(1), videoItem]) },
      ])
      const result = await handler(post(body))

      expect(result.statusCode).toBe(202)
      expect(parseBody(result)).toEqual({ accepted: 2, duplicates: 0 })
      expect(sent).toHaveLength(1)
      expect(sent[0]!).toHaveLength(2)
      expect(sent[0]![0]!.meta.s3Key).toBeUndefined()
      expect(sent[0]![1]!.meta).toMatchObject({
        s3Key: final,
        mime: 'video/quicktime',
        bytes: 9_000_000,
      })
      expect(sent[0]![1]!).not.toHaveProperty('attachment')
      expect(s3Mock.commandCalls(CopyObjectCommand)).toHaveLength(1)
      expect(s3Mock.commandCalls(CopyObjectCommand)[0]!.args[0].input).toMatchObject({
        Key: final,
        CopySource: `wos-assets/${staged}`,
      })
    })

    it('refuses the whole batch with 409 when the file of one item is missing', async () => {
      s3Mock.on(HeadObjectCommand).rejects(
        new NotFound({ message: 'UnknownError', $metadata: { httpStatusCode: 404 } }),
      )
      const { deps, sent } = makeDeps()
      const handler = createProduceHandler(deps)
      const body = multipartBody(boundary, [
        { name: 'events', data: JSON.stringify([envelopeN(1), videoItem, envelopeN(3)]) },
      ])
      const result = await handler(post(body))

      expect(result.statusCode).toBe(409)
      expect(parseBody(result).code).toBe('upload_missing')
      expect(sent).toHaveLength(0)
      expect(writes()).toEqual([])
    })

    it('leaves the ledger alone when the file of one item vanishes between its check and its move', async () => {
      s3Mock.on(HeadObjectCommand).rejects(missing())
      s3Mock
        .on(HeadObjectCommand, { Bucket: 'wos-assets', Key: staged })
        .resolves({ ContentLength: 9_000_000, ContentType: 'video/quicktime' })
      s3Mock.on(CopyObjectCommand).rejects(
        new NoSuchKey({
          message: 'The specified key does not exist.',
          $metadata: { httpStatusCode: 404 },
        }),
      )
      const { deps, sent } = makeDeps()
      const result = await createProduceHandler(deps)(post(batch([envelopeN(1), videoItem])))

      expect(result.statusCode).toBe(409)
      expect(parseBody(result).code).toBe('upload_missing')
      expect(sent).toHaveLength(0)
      expect(ledgerWrites()).toEqual([])
    })

    it('attaches the file once when two items carry the same event', async () => {
      const objects = new Map([[staged, { ContentLength: 9_000_000, ContentType: 'video/quicktime' }]])
      s3Mock.on(HeadObjectCommand).callsFake(({ Key }: { Key: string }) => {
        const object = objects.get(Key)
        if (!object) throw missing()
        return object
      })
      s3Mock.on(CopyObjectCommand).callsFake(({ Key, CopySource }: { Key: string; CopySource: string }) => {
        const object = objects.get(CopySource.replace('wos-assets/', ''))
        if (!object) throw new NoSuchKey({ message: 'gone', $metadata: { httpStatusCode: 404 } })
        objects.set(Key, object)
        return {}
      })
      s3Mock.on(DeleteObjectCommand).callsFake(({ Key }: { Key: string }) => {
        objects.delete(Key)
        return {}
      })
      const { deps, sent } = makeDeps()
      const result = await createProduceHandler(deps)(post(batch([videoItem, videoItem])))

      expect(result.statusCode).toBe(202)
      expect([...objects.keys()]).toEqual([final])
      expect(sent[0]!.map((env) => env.meta.s3Key)).toEqual([final, final])
    })
  })

  describe('one refused event', () => {
    const TRIP_START = '0197d2a6-cccc-4bbb-8ccc-000000000001'
    const FIX = '0197d2a6-cccc-4bbb-8ccc-000000000002'
    const NOTE = '0197d2a6-cccc-4bbb-8ccc-000000000003'
    const idOf = (n: number) => envelopeN(n).eventId
    const uploaded = (n: number, ext: string, eventId = idOf(n)) => ({
      ...envelopeN(n),
      type: 'video',
      attachment: { uploadKey: `uploads/${eventId}/attachment.${ext}` },
    })
    const revision = (type: 'event_edit' | 'event_delete', targetEventId: string, over: object = {}) => ({
      ...envelopeN(4),
      type,
      meta: { targetEventId, ...over },
    })
    const tripDelete = { ...envelopeN(2), type: 'trip_delete', meta: {} }

    beforeEach(() => {
      const objects: Record<string, { ContentLength: number; ContentType: string }> = {
        [`uploads/${idOf(3)}/attachment.mov`]: { ContentLength: 9_000_000, ContentType: 'video/quicktime' },
        [`uploads/${idOf(4)}/attachment.mp4`]: { ContentLength: 300 * 1024 * 1024, ContentType: 'video/mp4' },
        [`uploads/${idOf(5)}/attachment.mp4`]: { ContentLength: 4_000, ContentType: 'image/gif' },
        [`uploads/${idOf(6)}/attachment.mp4`]: { ContentLength: 4_000, ContentType: 'video/quicktime' },
      }
      s3Mock.on(HeadObjectCommand).callsFake(({ Key }: { Key: string }) => {
        if (!objects[Key]) throw missing()
        return objects[Key]
      })
      s3Mock.on(CopyObjectCommand).resolves({})
      s3Mock.on(DeleteObjectCommand).resolves({})

      const rows: Record<string, Record<string, unknown>> = {
        [`EV#${TRIP_START}`]: { type: 'trip_start', tripId: 'trip-7' },
        [`EV#${FIX}`]: { type: 'location_stream', tripId: 'trip-7' },
        [`EV#${NOTE}`]: { type: 'note', tripId: 'trip-7' },
        'TRIP#trip-7': { startedAt: '2026-07-01T08:00:00.000Z' },
      }
      ddbMock
        .on(GetCommand)
        .callsFake(({ Key }: { Key: { pk: string } }) => (rows[Key.pk] ? { Item: rows[Key.pk] } : {}))
    })

    it.each<[string, object, number, string | RegExp]>([
      ['an invalid envelope', { ...envelopeN(4), createdAt: 'yesterday' }, 400, /^invalid envelope: createdAt/],
      ['a payload of neither shape', { hello: 'world' }, 400, /^unrecognized event envelope: /],
      ['the delete of a trip_start', revision('event_delete', TRIP_START), 400, 'a trip_start event cannot be deleted'],
      [
        'the move of a stream fix',
        revision('event_edit', FIX, { place: { lat: 1, lon: 2 } }),
        400,
        'a location_stream event cannot be moved',
      ],
      [
        'a new time in the future',
        revision('event_edit', NOTE, { newCreatedAt: '2026-07-02T10:00:00.000Z' }),
        400,
        'meta.newCreatedAt is more than five minutes in the future',
      ],
      [
        'a new time before the trip',
        revision('event_edit', NOTE, { newCreatedAt: '2026-06-01T00:00:00.000Z' }),
        400,
        'meta.newCreatedAt is before the trip, which started at 2026-07-01T08:00:00.000Z',
      ],
      [
        'a trip_delete with a file',
        { ...tripDelete, eventId: idOf(4), attachment: { uploadKey: `uploads/${idOf(4)}/attachment.mp4` } },
        400,
        'trip_delete carries no attachment',
      ],
      [
        "another event's upload key",
        uploaded(4, 'mov', idOf(3)),
        400,
        'attachment.uploadKey does not belong to this event',
      ],
      ['a file over the cap', uploaded(4, 'mp4'), 413, /^attachment is 300 MB — the cap is 250 MB/],
      ['a file of a type outside the list', uploaded(5, 'mp4'), 415, /^content type image\/gif is not accepted/],
      ['a file whose type does not match its key', uploaded(6, 'mp4'), 415, /does not match/],
      ['a file that was never uploaded', uploaded(7, 'mp4'), 409, /^attachment upload not found/],
    ])('%s: nothing of the batch is written or sent', async (_label, refused, status, reason) => {
      const { deps, sent } = makeDeps()
      // stored, they would write a row, the tombstone of a trip and a file
      const before = [envelopeN(1), tripDelete, uploaded(3, 'mov')]
      const result = await createProduceHandler(deps)(post(batch([...before, refused, envelopeN(8)])))

      expect(result.statusCode).toBe(status)
      if (typeof reason === 'string') expect(parseBody(result).error).toBe(reason)
      else expect(parseBody(result).error).toMatch(reason)
      expect(writes()).toEqual([])
      expect(sent).toHaveLength(0)
    })

    it('the answer is that of the first one', async () => {
      const neverUploaded = uploaded(7, 'mp4')
      const undeletable = revision('event_delete', TRIP_START)
      const { deps } = makeDeps()
      const handler = createProduceHandler(deps)
      const answers = [
        await handler(post(batch([neverUploaded, undeletable]))),
        await handler(post(batch([undeletable, neverUploaded]))),
      ]
      expect(answers.map((answer) => answer.statusCode)).toEqual([409, 400])
    })
  })

  it('gives the events of a batch one receipt time and seqs in their order', async () => {
    const fixes = Array.from({ length: 20 }, (_, i) => ({
      ...envelopeN(0),
      eventId: `0197d2a6-aaaa-4bbb-8ccc-0000000001${String(i).padStart(2, '0')}`,
    }))
    const { deps, sent } = makeDeps()
    let ticks = 0
    deps.now = () => new Date(Date.parse('2026-07-02T09:00:00.000Z') + ticks++)
    await createProduceHandler(deps)(post(batch(fixes)))

    expect(sent[0]!.map((env) => env.eventId)).toEqual(fixes.map((fix) => fix.eventId))
    const seqs = sent[0]!.map((env) => env.seq!)
    expect(seqs.every(isSeq)).toBe(true)
    expect(new Set(seqs).size).toBe(20)
    expect(seqs).toEqual([...seqs].sort())
    expect(new Set(sent[0]!.map((env) => env.receivedAt))).toEqual(new Set(['2026-07-02T09:00:00.000Z']))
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

  const stateUpdate = () =>
    ddbMock
      .commandCalls(UpdateCommand)
      .map((c) => c.args[0].input)
      .find((input) => input.Key?.pk === 'TRIP#trip-9')

  it('stores publishWhileLive false from trip_start before the event reaches Kafka', async () => {
    const { deps } = makeDeps()
    let storedBeforeSend = false
    deps.sendEnvelopes = async () => {
      storedBeforeSend = stateUpdate() !== undefined
    }
    const held = { ...tripStart, meta: { publishWhileLive: false } }
    const body = multipartBody(boundary, [{ name: 'event', data: JSON.stringify(held) }])
    expect((await createProduceHandler(deps)(post(body))).statusCode).toBe(202)
    const update = stateUpdate()
    expect(update?.UpdateExpression).toContain(
      'publishWhileLive = if_not_exists(publishWhileLive, :off)',
    )
    expect(update?.ExpressionAttributeValues).toMatchObject({ ':off': false })
    expect(storedBeforeSend).toBe(true)
  })

  it.each([{}, { publishWhileLive: true }])(
    'leaves publishWhileLive unset for a trip_start with meta %o',
    async (meta) => {
      const { deps } = makeDeps()
      const body = multipartBody(boundary, [
        { name: 'event', data: JSON.stringify({ ...tripStart, meta }) },
      ])
      await createProduceHandler(deps)(post(body))
      expect(stateUpdate()?.UpdateExpression).not.toContain('publishWhileLive')
      expect(stateUpdate()?.ExpressionAttributeValues).not.toHaveProperty(':off')
    },
  )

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

describe('event_edit with a new time or place', () => {
  const TARGET = '0197d2a6-2222-4bbb-8ccc-ddddeeee0001'
  const move = (meta: Envelope['meta'], over: Partial<Envelope> = {}): Envelope => ({
    schema: 1,
    eventId: '0197d2a6-2222-4bbb-8ccc-ddddeeee0002',
    type: 'event_edit',
    createdAt: '2026-07-02T08:59:00.000Z',
    tzOffsetMin: null,
    tripId: 'trip-5',
    streamSessionId: null,
    text: null,
    meta: { targetEventId: TARGET, ...meta },
    ...over,
  })
  const target = (type: CanonicalType) =>
    ddbMock
      .on(GetCommand, { TableName: 'wos-ledger', Key: { pk: `EV#${TARGET}`, sk: 'META' } })
      .resolves({ Item: { type, tripId: 'trip-5' } })
  const trip = (Item: Record<string, unknown>) =>
    ddbMock
      .on(GetCommand, { TableName: 'wos-ledger', Key: { pk: 'TRIP#trip-5', sk: 'STATE' } })
      .resolves({ Item })
  const send = async (envelope: Envelope) => {
    const { deps, sent } = makeDeps()
    const body = multipartBody(boundary, [{ name: 'event', data: JSON.stringify(envelope) }])
    const result = await createProduceHandler(deps)(post(body))
    return { status: result.statusCode, error: parseBody(result).error as string | undefined, sent }
  }
  const stored = () =>
    ddbMock.commandCalls(PutCommand).filter((call) => call.args[0].input.Item?.sk === 'META')

  it('accepts a new time and place for a photo inside its trip', async () => {
    target('photo')
    trip({ startedAt: '2026-07-01T08:00:00.000Z' })
    const { status, sent } = await send(
      move({ newCreatedAt: '2026-07-01T09:30:00-07:00', place: { lat: 37.8, lon: -122.4 } }),
    )
    expect(status).toBe(202)
    expect(sent[0]![0]).toMatchObject({ type: 'event_edit', tripId: 'trip-5', text: null })
    const trips = ddbMock
      .commandCalls(GetCommand)
      .map((call) => call.args[0].input)
      .filter((input) => input.Key?.pk === 'TRIP#trip-5')
    expect(trips).toEqual([expect.objectContaining({ ConsistentRead: true })])
  })

  it('accepts a move whose target has not arrived', async () => {
    const { status, sent } = await send(
      move({ newCreatedAt: '2026-06-01T00:00:00.000Z', place: null }),
    )
    expect(status).toBe(202)
    expect(sent).toHaveLength(1)
  })

  it.each([
    'trip_start',
    'trip_end',
    'trip_pause',
    'trip_resume',
    'trip_summary',
    'location_stream',
    'sensor_snapshot',
    'bluetooth',
    'llm_exchange',
    'bot_reply',
    'stay',
  ] as const)('400s a move of a %s event and stores nothing', async (type) => {
    target(type)
    const moves: Envelope['meta'][] = [
      { newCreatedAt: '2026-07-02T08:00:00.000Z' },
      { place: { lat: 1, lon: 2 } },
    ]
    for (const meta of moves) {
      const { status, error, sent } = await send(move(meta))
      expect(status).toBe(400)
      expect(error).toBe(`a ${type} event cannot be moved`)
      expect(sent).toHaveLength(0)
    }
    expect(stored()).toHaveLength(0)
  })

  it('400s a place of null for a location event, and accepts a new place for it', async () => {
    target('location')
    const cleared = await send(move({ place: null }))
    expect(cleared).toMatchObject({ status: 400, error: 'a location event needs a place' })
    expect((await send(move({ place: { lat: 1, lon: 2 } }))).status).toBe(202)
  })

  it('lets a note lose its place', async () => {
    target('note')
    expect((await send(move({ place: null }))).status).toBe(202)
  })

  it('400s a time more than five minutes after receipt, also before the target arrives', async () => {
    const late = await send(move({ newCreatedAt: '2026-07-02T09:05:00.001Z' }))
    expect(late).toMatchObject({
      status: 400,
      error: 'meta.newCreatedAt is more than five minutes in the future',
    })
    expect((await send(move({ newCreatedAt: '2026-07-02T02:05:00-07:00' }))).status).toBe(202)
  })

  it("400s a time outside the trip, naming the trip's start or end", async () => {
    target('note')
    trip({ startedAt: '2026-06-28T09:00:00-07:00', endedAt: '2026-07-01T18:00:00.000Z' })
    expect(await send(move({ newCreatedAt: '2026-06-28T15:59:59.999Z' }))).toMatchObject({
      status: 400,
      error: 'meta.newCreatedAt is before the trip, which started at 2026-06-28T16:00:00.000Z',
    })
    expect(await send(move({ newCreatedAt: '2026-07-01T18:00:00.001Z' }))).toMatchObject({
      status: 400,
      error: 'meta.newCreatedAt is after the trip, which ended at 2026-07-01T18:00:00.000Z',
    })
    for (const newCreatedAt of ['2026-06-28T16:00:00.000Z', '2026-07-01T18:00:00.000Z']) {
      expect((await send(move({ newCreatedAt }))).status).toBe(202)
    }
    // a place alone is not checked against the trip's dates
    expect((await send(move({ place: { lat: 1, lon: 2 } }))).status).toBe(202)
  })

  it('checks only the start of a trip that has not ended, and nothing without a trip row', async () => {
    target('note')
    trip({ startedAt: '2026-06-28T16:00:00.000Z' })
    expect((await send(move({ newCreatedAt: '2026-07-02T09:00:00.000Z' }))).status).toBe(202)
    ddbMock
      .on(GetCommand, { TableName: 'wos-ledger', Key: { pk: 'TRIP#trip-5', sk: 'STATE' } })
      .resolves({})
    expect((await send(move({ newCreatedAt: '2020-01-01T00:00:00.000Z' }))).status).toBe(202)
  })

  it("records on the event's own row whether it came with coordinates", async () => {
    const { deps } = makeDeps()
    const handler = createProduceHandler(deps)
    for (const fixture of ['legacy-location.json', 'legacy-note.json']) {
      const body = multipartBody(boundary, [{ name: 'event', data: readFixture(fixture) }])
      expect((await handler(post(body))).statusCode).toBe(202)
    }
    const rows = stored().map((call) => call.args[0].input.Item)
    expect(rows.map((row) => [row?.type, row?.located])).toEqual([
      ['location', true],
      ['note', false],
    ])
  })

  it('still refuses new text for a type whose text cannot change', async () => {
    target('location_stream')
    const result = await send(move({}, { text: 'hello' }))
    expect(result).toMatchObject({ status: 400, error: 'a location_stream event cannot be edited' })
  })
})

describe('trip_delete', () => {
  const tripDelete: Envelope = {
    schema: 1,
    eventId: '0197d2a6-1111-4bbb-8ccc-ddddeeee0099',
    type: 'trip_delete',
    createdAt: '2026-07-09T10:00:00.000Z',
    tzOffsetMin: null,
    tripId: 'trip-9',
    streamSessionId: null,
    text: null,
    meta: {},
  }
  const note: Envelope = {
    ...tripDelete,
    eventId: '0197d2a6-1111-4bbb-8ccc-ddddeeee0098',
    type: 'note',
    text: 'still capturing',
  }
  const single = (env: unknown) => multipartBody(boundary, [{ name: 'event', data: JSON.stringify(env) }])
  const isTombstone = (input: { Key?: Record<string, unknown>; UpdateExpression?: string }) =>
    input.Key?.pk === 'TRIP#trip-9' && (input.UpdateExpression ?? '').includes('deletedAt')
  const tombstoneWrites = () =>
    ddbMock.commandCalls(UpdateCommand).filter((c) => isTombstone(c.args[0].input))
  const activeDeletes = () =>
    ddbMock.commandCalls(DeleteCommand).filter((c) => c.args[0].input.Key?.pk === 'ACTIVE')

  it('writes the tombstone with visibility hidden and clears the active trip before it reaches Kafka', async () => {
    const { deps, sent } = makeDeps()
    const atSend: { tombstones: number; activeDeletes: number }[] = []
    deps.sendEnvelopes = vi.fn(async (envelopes: Envelope[]) => {
      atSend.push({ tombstones: tombstoneWrites().length, activeDeletes: activeDeletes().length })
      sent.push(envelopes)
    })
    const result = await createProduceHandler(deps)(post(single(tripDelete)))

    expect(result.statusCode).toBe(202)
    expect(parseBody(result)).toMatchObject({ eventId: tripDelete.eventId, duplicate: false })
    expect(atSend).toEqual([{ tombstones: 1, activeDeletes: 1 }])
    expect(tombstoneWrites()[0]!.args[0].input).toMatchObject({
      UpdateExpression:
        'SET tripId = :tripId, deletedAt = if_not_exists(deletedAt, :at), visibility = :hidden',
      ExpressionAttributeValues: { ':at': '2026-07-09T10:00:00.000Z', ':hidden': 'hidden' },
    })
    // the pointer goes only when it names this trip
    expect(activeDeletes()[0]!.args[0].input).toMatchObject({
      Key: { pk: 'ACTIVE', sk: 'TRIP' },
      ConditionExpression: 'tripId = :tripId',
      ExpressionAttributeValues: { ':tripId': 'trip-9' },
    })
    // produced with the trip id as its key, on the trip's partition
    expect(sent).toHaveLength(1)
    expect(messageKeyFor(sent[0]![0]!)).toBe('trip-9')
    expect(sent[0]![0]).toMatchObject({ type: 'trip_delete', tripId: 'trip-9', meta: {} })
  })

  it('leaves the active pointer of another trip in place', async () => {
    ddbMock
      .on(DeleteCommand, { Key: { pk: 'ACTIVE', sk: 'TRIP' } })
      .rejects(Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' }))
    const { deps, sent } = makeDeps()
    const result = await createProduceHandler(deps)(post(single(tripDelete)))
    expect(result.statusCode).toBe(202)
    expect(sent).toHaveLength(1)
  })

  it('answers a repeated post as a duplicate and records the tombstone again, keeping its first time', async () => {
    ddbMock
      .on(PutCommand)
      .rejects(Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' }))
    ddbMock
      .on(GetCommand, { Key: { pk: `EV#${tripDelete.eventId}`, sk: 'META' } })
      .resolves({ Item: { status: 'produced', seq: '01J0000000000000000000000A' } })
    const { deps, sent } = makeDeps()
    const result = await createProduceHandler(deps)(post(single(tripDelete)))
    expect(parseBody(result)).toMatchObject({ duplicate: true, seq: '01J0000000000000000000000A' })
    expect(sent).toHaveLength(0)
    expect(tombstoneWrites()).toHaveLength(1) // if_not_exists keeps the first deletedAt
  })

  it('accepts a trip_delete beside edits and deletes in a batch', async () => {
    const edit: Envelope = {
      ...note,
      eventId: '0197d2a6-1111-4bbb-8ccc-ddddeeee0097',
      type: 'event_edit',
      text: 'fixed',
      meta: { targetEventId: note.eventId },
    }
    const { deps, sent } = makeDeps()
    const body = multipartBody(boundary, [{ name: 'events', data: JSON.stringify([edit, tripDelete]) }])
    const result = await createProduceHandler(deps)(post(body))
    expect(parseBody(result)).toEqual({ accepted: 2, duplicates: 0 })
    expect(sent[0]!.map((env) => env.type)).toEqual(['event_edit', 'trip_delete'])
    expect(tombstoneWrites()).toHaveLength(1)
  })

  it('accepts a trip the ledger has not seen', async () => {
    const { deps, sent } = makeDeps()
    const result = await createProduceHandler(deps)(post(single({ ...tripDelete, tripId: 'never-seen' })))
    expect(result.statusCode).toBe(202)
    expect(sent[0]![0]!.tripId).toBe('never-seen')
  })

  it('still accepts and produces an event that arrives for the trip afterwards', async () => {
    ddbMock
      .on(GetCommand, { Key: { pk: 'TRIP#trip-9', sk: 'STATE' } })
      .resolves({ Item: { tripId: 'trip-9', deletedAt: '2026-07-09T10:00:00.000Z', visibility: 'hidden' } })
    const { deps, sent } = makeDeps()
    const result = await createProduceHandler(deps)(post(single(note)))
    expect(result.statusCode).toBe(202)
    expect(sent[0]![0]!.eventId).toBe(note.eventId)
  })

  describe('a late trip_start', () => {
    const tripStart: Envelope = {
      ...tripDelete,
      eventId: '0197d2a6-1111-4bbb-8ccc-ddddeeee0001',
      type: 'trip_start',
      createdAt: '2026-07-04T16:00:00.000Z',
      text: 'SF · Jul 2026',
    }
    const activePuts = () => ddbMock.commandCalls(PutCommand).filter((c) => c.args[0].input.Item?.pk === 'ACTIVE')

    it('does not make a deleted trip active', async () => {
      ddbMock
        .on(UpdateCommand, { Key: { pk: 'TRIP#trip-9', sk: 'STATE' } })
        .resolves({ Attributes: { tripId: 'trip-9', deletedAt: '2026-07-09T10:00:00.000Z' } })
      const { deps, sent } = makeDeps()
      const result = await createProduceHandler(deps)(post(single(tripStart)))
      expect(result.statusCode).toBe(202)
      expect(activePuts()).toHaveLength(0)
      expect(sent).toHaveLength(1)
    })

    it('takes the pointer back when the trip was deleted between its two writes', async () => {
      // the trip row had no tombstone when trip_start updated it, and has one right after
      ddbMock.on(UpdateCommand, { Key: { pk: 'TRIP#trip-9', sk: 'STATE' } }).resolves({ Attributes: { tripId: 'trip-9' } })
      ddbMock
        .on(GetCommand, { Key: { pk: 'TRIP#trip-9', sk: 'STATE' } })
        .resolves({ Item: { deletedAt: '2026-07-09T10:00:00.000Z' } })
      const { deps } = makeDeps()
      await createProduceHandler(deps)(post(single(tripStart)))
      expect(activePuts()).toHaveLength(1)
      expect(activeDeletes()[0]!.args[0].input).toMatchObject({
        ConditionExpression: 'tripId = :tripId',
        ExpressionAttributeValues: { ':tripId': 'trip-9' },
      })
    })

    it('keeps the pointer of a trip that is not deleted', async () => {
      const { deps } = makeDeps()
      await createProduceHandler(deps)(post(single(tripStart)))
      expect(activePuts()).toHaveLength(1)
      expect(activeDeletes()).toHaveLength(0)
    })

    it('reads no tombstone when a newer trip holds the pointer', async () => {
      ddbMock.on(PutCommand).callsFake((input) => {
        if (input.Item?.pk === 'ACTIVE') {
          throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' })
        }
        return {}
      })
      const { deps } = makeDeps()
      expect((await createProduceHandler(deps)(post(single(tripStart)))).statusCode).toBe(202)
      const stateReads = ddbMock.commandCalls(GetCommand).filter((c) => c.args[0].input.Key?.pk === 'TRIP#trip-9')
      expect(stateReads).toHaveLength(0)
      expect(activeDeletes()).toHaveLength(0)
    })
  })

  it.each([
    ['without a trip', { tripId: null }, /trip_delete needs tripId/],
    ['with text', { text: 'gone' }, /trip_delete carries no text/],
    ['with device details', { meta: { device: { model: 'iPhone' } } }, /trip_delete carries an empty meta/],
  ])('400s a trip_delete %s and records nothing', async (_label, over, message) => {
    const { deps, sent } = makeDeps()
    const result = await createProduceHandler(deps)(post(single({ ...tripDelete, ...over })))
    expect(result.statusCode).toBe(400)
    expect(parseBody(result).error).toMatch(message)
    expect(sent).toHaveLength(0)
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0)
    expect(tombstoneWrites()).toHaveLength(0)
  })

  it('400s a trip_delete that carries a file, as a part or as an uploaded reference', async () => {
    const { deps, sent } = makeDeps()
    const handler = createProduceHandler(deps)
    const withPart = multipartBody(boundary, [
      { name: 'event', data: JSON.stringify(tripDelete) },
      { name: 'attachment', data: Buffer.alloc(8, 1), filename: 'x.jpg', contentType: 'image/jpeg' },
    ])
    const withReference = single({
      ...tripDelete,
      attachment: { uploadKey: `uploads/${tripDelete.eventId}/attachment.jpg` },
    })
    for (const body of [withPart, withReference]) {
      const result = await handler(post(body))
      expect(result.statusCode).toBe(400)
      expect(parseBody(result).error).toBe('trip_delete carries no attachment')
    }
    expect(sent).toHaveLength(0)
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0)
    expect(tombstoneWrites()).toHaveLength(0)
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

describe('log lines and the request id (docs/OBSERVABILITY.md)', () => {
  const REQUEST_ID = 'Ix2rChLRIAMEZIw='
  const IP = '203.0.113.77'
  const AGENT = 'BasicEventProducer/42 CFNetwork/3826 Darwin/25.0.0'
  type Line = Record<string, unknown>

  const capture = (sink?: () => void) => {
    const lines: Line[] = []
    const log = createLogger('produce', (line) => {
      sink?.()
      lines.push(JSON.parse(line) as Line)
    })
    return { lines, log }
  }

  /** A request as API Gateway delivers it: a request id, the caller's address and user agent. */
  const traced = (body: Buffer, token: string = OWNER, requestId: string | null = REQUEST_ID) => {
    const event = post(body, token)
    event.headers = { ...event.headers, 'user-agent': AGENT, 'x-forwarded-for': IP }
    event.requestContext = {
      ...event.requestContext,
      requestId: (requestId ?? undefined) as string,
      http: { ...event.requestContext.http, sourceIp: IP, userAgent: AGENT },
    }
    return event
  }

  const item = (n: number, over: Partial<Envelope> = {}): Envelope => ({
    schema: 1,
    eventId: `0197d2a6-bbbb-4bbb-8ccc-00000000000${n}`,
    type: 'location',
    createdAt: `2026-07-04T16:00:0${n}.000Z`,
    tzOffsetMin: -420,
    tripId: 'trip-7',
    streamSessionId: null,
    text: null,
    meta: { lat: 37.78392406041985, lon: -122.40103469417318, device: { idfv: 'D1A2B3C4-E5F6' } },
    ...over,
  })
  const single = (envelope: unknown) =>
    multipartBody(boundary, [{ name: 'event', data: JSON.stringify(envelope) }])
  const batch = (envelopes: unknown[]) =>
    multipartBody(boundary, [{ name: 'events', data: JSON.stringify(envelopes) }])

  const SECRET_KEYS =
    /^(authorization|token|bearer|headers|body|text|meta|metadata|device|idfv|sourceip|ip|useragent|lat|lon|latitude|longitude|alt|altitude)$/i
  /** Every text value under metadata.device in the v0.1.0 fixtures sent below: model, OS, app version, … */
  const DEVICE_VALUES = ['legacy-note.json', 'legacy-location.json', 'legacy-photo.json'].flatMap(
    (name) => {
      const fixture = JSON.parse(readFixture(name)) as { metadata: { device: object } }
      return Object.values(fixture.metadata.device).filter((v): v is string => typeof v === 'string')
    },
  )
  const SECRET_VALUES = [
    ...[OWNER, FRIEND, 'bearer', IP, AGENT, 'D1A2B3C4-E5F6', 'Moscone', '37.78', '-122.40'],
    ...DEVICE_VALUES,
  ]
  /**
   * The logger's timestamp on every line. Its digits can spell a secret value:
   * 14:30:26.540 holds the fixtures' OS version, 26.5.
   */
  const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

  /** Every way a line can carry something the logs must not hold. */
  const leaks = (value: unknown, path = ''): string[] => {
    if (typeof value === 'number') {
      return Number.isInteger(value) ? [] : [`${path}: fractional number, coordinate-shaped`]
    }
    if (typeof value === 'string') {
      if (path === 'time' && STAMP.test(value)) return []
      const found = SECRET_VALUES.filter((secret) => value.toLowerCase().includes(secret.toLowerCase()))
      if (/^[A-Za-z0-9_-]{40,}$/.test(value)) found.push('token-shaped')
      return found.map((secret) => `${path}: ${secret}`)
    }
    if (Array.isArray(value)) return value.flatMap((v, i) => leaks(v, `${path}[${i}]`))
    if (typeof value === 'object' && value !== null) {
      return Object.entries(value).flatMap(([key, v]) => [
        ...(path !== '' ? [`${path}.${key}: nested object`] : []),
        ...(SECRET_KEYS.test(key) ? [`${path}${key}: secret key`] : []),
        ...leaks(v, path === '' ? key : `${path}.${key}`),
      ])
    }
    return []
  }

  it('the privacy check catches a token-shaped field, a coordinate field, device metadata and nested metadata', () => {
    const { lines, log } = capture()
    childLogger(log, { requestId: REQUEST_ID }).info('request', { auth: mintToken() })
    log.info('request', { position: 37.78392406041985 })
    log.info('request', { lat: 37 })
    log.info('request', { model: 'iPhone13,3' })
    log.info('request', { appVersion: '0.1.0 (7)' })
    log.info('request', { extra: { idfv: 'x' } })
    log.info('request', { time: 'iPhone13,3' })
    expect(lines).toHaveLength(7)
    for (const line of lines) expect(leaks(line)).not.toEqual([])
  })

  it('the privacy check passes a clean line whose timestamp contains a secret value', () => {
    const { lines, log } = capture()
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      for (const instant of ['2026-12-22T14:30:26.540Z', '2026-12-22T14:30:37.781Z']) {
        vi.setSystemTime(new Date(instant))
        childLogger(log, { requestId: REQUEST_ID }).info('accepted', { eventId: item(1).eventId, type: 'location' })
      }
    } finally {
      vi.useRealTimers()
    }
    expect(lines.map((line) => line.time)).toEqual(['2026-12-22T14:30:26.540Z', '2026-12-22T14:30:37.781Z'])
    expect(lines.flatMap((line) => leaks(line))).toEqual([])
  })

  it('writes no token, body, coordinate, device metadata, IP address or user agent', async () => {
    const { lines, log } = capture()
    const handler = createProduceHandler({ ...makeDeps().deps, log })
    const failing = createProduceHandler({
      ...makeDeps().deps,
      log,
      sendEnvelopes: async () => {
        throw new Error('broker unreachable')
      },
    })
    const photo = multipartBody(boundary, [
      { name: 'event', data: readFixture('legacy-photo.json') },
      { name: 'blob', data: Buffer.alloc(64, 0xd8), filename: 'p.jpg', contentType: 'image/jpeg' },
    ])
    const statuses = [
      (await handler(traced(single(JSON.parse(readFixture('legacy-note.json')))))).statusCode,
      (await handler(traced(single(JSON.parse(readFixture('legacy-location.json')))))).statusCode,
      (await handler(traced(photo))).statusCode,
      (await handler(traced(batch([item(1), item(2)])))).statusCode,
      (await handler(traced(single({ ...item(3), createdAt: 'yesterday' })))).statusCode,
      (await handler(traced(single({ type: 'teleport', metadata: { latitude: 37.78 } })))).statusCode,
      (await handler(traced(single(item(4)), mintToken()))).statusCode,
      (await failing(traced(single(item(5))))).statusCode,
    ]

    expect(statuses).toEqual([202, 202, 202, 202, 400, 400, 401, 500])
    expect(new Set(lines.map((line) => line.msg))).toEqual(
      new Set(['request', 'accepted', 'batch accepted', 'rejected', 'produce failed']),
    )
    expect(lines.flatMap((line) => leaks(line))).toEqual([])
  })

  it('sends the API Gateway request id with every record, as the wos-request-id header', async () => {
    const { deps } = makeDeps()
    const handler = createProduceHandler(deps)
    await handler(traced(single(item(1))))
    await handler(traced(batch([item(2), item(3)])))

    expect(REQUEST_ID_HEADER).toBe('wos-request-id')
    expect(deps.sendEnvelopes).toHaveBeenNthCalledWith(
      1,
      [expect.objectContaining({ eventId: item(1).eventId })],
      { 'wos-request-id': REQUEST_ID },
    )
    expect(deps.sendEnvelopes).toHaveBeenNthCalledWith(
      2,
      [
        expect.objectContaining({ eventId: item(2).eventId }),
        expect.objectContaining({ eventId: item(3).eventId }),
      ],
      { 'wos-request-id': REQUEST_ID },
    )
  })

  it('sends no header for a request without a request id', async () => {
    const { deps } = makeDeps()
    await createProduceHandler(deps)(traced(single(item(1)), OWNER, null))
    expect(deps.sendEnvelopes).toHaveBeenCalledWith(
      [expect.objectContaining({ eventId: item(1).eventId })],
      undefined,
    )
  })

  it('names every event of the request before it calls S3 or DynamoDB', async () => {
    const callsWhenLogged: number[] = []
    const { lines, log } = capture(() =>
      callsWhenLogged.push(s3Mock.calls().length + ddbMock.calls().length),
    )
    await createProduceHandler({ ...makeDeps().deps, log })(traced(batch([item(1), item(2)])))

    expect(lines[0]).toMatchObject({
      level: 'info',
      msg: 'request',
      requestId: REQUEST_ID,
      events: 2,
      eventIds: [item(1).eventId, item(2).eventId],
    })
    expect(callsWhenLogged[0]).toBe(0)
  })

  it('names a v0.1.0 payload by the id it is accepted under', async () => {
    const { lines, log } = capture()
    await createProduceHandler({ ...makeDeps().deps, log })(
      traced(single(JSON.parse(readFixture('legacy-note.json')))),
    )
    expect(lines.find((line) => line.msg === 'request')).toMatchObject({
      events: 1,
      eventIds: ['e3b7a0f2-8c4d-4e5a-9b1c-2d3e4f5a6b7c'],
    })
    expect(lines.find((line) => line.msg === 'accepted')).toMatchObject({
      eventId: 'e3b7a0f2-8c4d-4e5a-9b1c-2d3e4f5a6b7c',
    })
  })

  it('names events, targets and questions in lower case, as `just trace` looks for them', async () => {
    const { lines, log } = capture()
    const handler = createProduceHandler({ ...makeDeps().deps, log })
    const upper = (envelope: Envelope, key: string): Envelope => ({
      ...envelope,
      eventId: envelope.eventId.toUpperCase(),
      meta: { ...envelope.meta, [key]: item(1).eventId.toUpperCase() },
    })
    const edit = item(2, { type: 'event_edit', text: 'fixed', meta: {} })
    const reply = item(3, { type: 'bot_reply', text: 'hi', meta: {} })
    await handler(traced(batch([upper(edit, 'targetEventId'), upper(reply, 'replyTo')])))

    expect(lines[0]).toMatchObject({ msg: 'request', eventIds: [edit.eventId, reply.eventId] })
    expect(lines.filter((line) => line.msg === 'accepted')).toMatchObject([
      { eventId: edit.eventId, targetEventId: item(1).eventId },
      { eventId: reply.eventId, replyTo: item(1).eventId },
    ])
  })

  it('leaves out an id that is not a UUID, which the event is not accepted under', async () => {
    const { lines, log } = capture()
    const legacy = { ...JSON.parse(readFixture('legacy-note.json')), id: 'note-17' }
    await createProduceHandler({ ...makeDeps().deps, log })(traced(single(legacy)))
    expect(lines.find((line) => line.msg === 'request')).toMatchObject({ events: 1, eventIds: [] })
  })

  it('logs each accepted event with its ids, whether it was a duplicate and whether it was sent', async () => {
    const { lines, log } = capture()
    await createProduceHandler({ ...makeDeps().deps, log })(traced(single(item(1))))
    const accepted = lines.find((line) => line.msg === 'accepted')
    expect(accepted).toMatchObject({
      level: 'info',
      requestId: REQUEST_ID,
      eventId: item(1).eventId,
      type: 'location',
      tripId: 'trip-7',
      duplicate: false,
      produced: true,
    })
    expect(isSeq(accepted!.seq as string)).toBe(true)
  })

  it('logs one accepted line per event of a batch, then the batch totals', async () => {
    ddbMock.on(PutCommand).callsFake((input) => {
      if (input.Item?.pk === `EV#${item(2).eventId}`) {
        throw Object.assign(new Error('The conditional request failed'), {
          name: 'ConditionalCheckFailedException',
        })
      }
      return {}
    })
    ddbMock
      .on(GetCommand, { TableName: 'wos-ledger', Key: { pk: `EV#${item(2).eventId}`, sk: 'META' } })
      .resolves({ Item: { status: 'produced', seq: '01ARZ3NDEKTSV4RRFFQ69G5FAV' } })
    const { lines, log } = capture()
    await createProduceHandler({ ...makeDeps().deps, log })(
      traced(batch([item(1), item(2), item(3)])),
    )

    expect(lines.map((line) => line.msg)).toEqual([
      'request',
      'accepted',
      'accepted',
      'accepted',
      'batch accepted',
    ])
    expect(lines.slice(1, 4)).toMatchObject([
      { eventId: item(1).eventId, duplicate: false, produced: true, requestId: REQUEST_ID },
      {
        eventId: item(2).eventId,
        seq: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
        duplicate: true,
        produced: false,
        requestId: REQUEST_ID,
      },
      { eventId: item(3).eventId, duplicate: false, produced: true, requestId: REQUEST_ID },
    ])
    expect(lines[4]).toMatchObject({ accepted: 2, duplicates: 1, requestId: REQUEST_ID })
  })

  it('names the event an edit changes and the event a reply answers', async () => {
    const { lines, log } = capture()
    const handler = createProduceHandler({ ...makeDeps().deps, log })
    const target = item(1).eventId
    await handler(
      traced(single(item(2, { type: 'event_edit', text: 'fixed', meta: { targetEventId: target } }))),
    )
    await handler(traced(single(item(3, { type: 'bot_reply', text: 'hi', meta: { replyTo: target } }))))

    const accepted = lines.filter((line) => line.msg === 'accepted')
    expect(accepted[0]).toMatchObject({ eventId: item(2).eventId, targetEventId: target })
    expect(accepted[1]).toMatchObject({ eventId: item(3).eventId, replyTo: target })
  })

  it('logs a refused request as rejected, with the status, the reason and the event ids', async () => {
    const { lines, log } = capture()
    const handler = createProduceHandler({ ...makeDeps().deps, log })
    const result = await handler(traced(single({ ...item(1), createdAt: 'yesterday' })))

    expect(result.statusCode).toBe(400)
    expect(lines.at(-1)).toEqual({
      level: 'warn',
      component: 'produce',
      msg: 'rejected',
      time: expect.any(String),
      requestId: REQUEST_ID,
      status: 400,
      reason: parseBody(result).error,
      eventIds: [item(1).eventId],
    })
  })

  it('logs rejected for a body it cannot read, a missing upload and an oversized file', async () => {
    s3Mock.on(HeadObjectCommand).rejects(
      new NotFound({ message: 'UnknownError', $metadata: { httpStatusCode: 404 } }),
    )
    const { lines, log } = capture()
    const handler = createProduceHandler({ ...makeDeps().deps, log })
    const statuses = [
      (await handler(traced(multipartBody(boundary, [{ name: 'events', data: '[{' }])))).statusCode,
      (
        await handler(
          traced(
            single({
              ...item(1, { type: 'video' }),
              attachment: { uploadKey: `uploads/${item(1).eventId}/attachment.mp4` },
            }),
          ),
        )
      ).statusCode,
      (
        await handler(
          traced(
            multipartBody(boundary, [
              { name: 'event', data: JSON.stringify(item(2, { type: 'photo' })) },
              {
                name: 'attachment',
                data: Buffer.alloc(4 * 1024 * 1024 + 1),
                filename: 'p.jpg',
                contentType: 'image/jpeg',
              },
            ]),
          ),
        )
      ).statusCode,
    ]

    expect(statuses).toEqual([400, 409, 413])
    expect(lines.filter((line) => line.msg === 'rejected')).toMatchObject([
      { level: 'warn', status: 400, reason: 'events part is not valid JSON', requestId: REQUEST_ID },
      { level: 'warn', status: 409, eventIds: [item(1).eventId], requestId: REQUEST_ID },
      { level: 'warn', status: 413, eventIds: [item(2).eventId], requestId: REQUEST_ID },
    ])
  })

  it('names the events of a batch it refuses for carrying a file part', async () => {
    const { lines, log } = capture()
    const result = await createProduceHandler({ ...makeDeps().deps, log })(
      traced(
        multipartBody(boundary, [
          { name: 'events', data: JSON.stringify([item(1), item(2)]) },
          { name: 'attachment', data: Buffer.alloc(64), filename: 'p.jpg', contentType: 'image/jpeg' },
        ]),
      ),
    )

    expect(result.statusCode).toBe(400)
    expect(lines).toMatchObject([
      {
        level: 'warn',
        msg: 'rejected',
        status: 400,
        eventIds: [item(1).eventId, item(2).eventId],
        requestId: REQUEST_ID,
      },
    ])
  })

  it('writes the lines about an uploaded attachment with the request id', async () => {
    const staged = `uploads/${item(1).eventId}/attachment.mp4`
    const missing = () => new NotFound({ message: 'UnknownError', $metadata: { httpStatusCode: 404 } })
    const video = single({ ...item(1, { type: 'video', meta: {} }), attachment: { uploadKey: staged } })
    s3Mock.on(HeadObjectCommand).rejects(missing())
    s3Mock
      .on(HeadObjectCommand, { Bucket: 'wos-assets', Key: staged })
      .resolvesOnce({ ContentLength: 2048, ContentType: 'video/mp4' })
      .rejects(missing())
    s3Mock.on(CopyObjectCommand).resolves({})
    s3Mock.on(DeleteObjectCommand).rejects(new Error('AccessDenied'))
    const { lines, log } = capture()
    const handler = createProduceHandler({ ...makeDeps().deps, log })

    expect((await handler(traced(video))).statusCode).toBe(202)
    expect((await handler(traced(video))).statusCode).toBe(409)
    const attachmentLines = lines.filter((line) => /^(attachment|staged)/.test(String(line.msg)))
    expect(attachmentLines).toMatchObject([
      { level: 'warn', msg: 'staged upload not deleted', uploadKey: staged, requestId: REQUEST_ID },
      { level: 'info', msg: 'attachment promoted', bytes: 2048, requestId: REQUEST_ID },
      { level: 'warn', msg: 'attachment upload missing', uploadKey: staged, requestId: REQUEST_ID },
    ])
  })

  it('writes no line for a request without a valid owner token', async () => {
    const { lines, log } = capture()
    const handler = createProduceHandler({ ...makeDeps().deps, log })
    expect((await handler(traced(single(item(1)), mintToken()))).statusCode).toBe(401)
    expect((await handler(traced(single(item(1)), FRIEND))).statusCode).toBe(403)
    expect(lines).toEqual([])
  })

  it('logs produce failed with the request id and the event ids when the send fails', async () => {
    const { lines, log } = capture()
    const handler = createProduceHandler({
      ...makeDeps().deps,
      log,
      sendEnvelopes: async () => {
        throw new Error('broker unreachable')
      },
    })
    const result = await handler(traced(batch([item(1), item(2)])))

    expect(result.statusCode).toBe(500)
    expect(lines.at(-1)).toMatchObject({
      level: 'error',
      msg: 'produce failed',
      requestId: REQUEST_ID,
      eventIds: [item(1).eventId, item(2).eventId],
      err: 'Error: broker unreachable',
    })
  })

  it('answers as usual when the log sink throws', async () => {
    const log = createLogger('produce', () => {
      throw new Error('EPIPE')
    })
    const { deps, sent } = makeDeps()
    const result = await createProduceHandler({ ...deps, log })(traced(single(item(1))))
    expect(result.statusCode).toBe(202)
    expect(sent).toHaveLength(1)
  })
})
