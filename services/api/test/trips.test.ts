import { beforeEach, describe, expect, it } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda'
import { CloudFrontClient, CreateInvalidationCommand } from '@aws-sdk/client-cloudfront'
import { hashToken, type TokenEntry } from '@wos/shared'
import { createTripsHandler, PUBLISH_COOLDOWN_SEC, type TripsDeps } from '../src/trips.js'
import { apiEvent, parseBody } from './helpers.js'

const ddbMock = mockClient(DynamoDBDocumentClient)
const s3Mock = mockClient(S3Client)
const lambdaMock = mockClient(LambdaClient)
const cloudFrontMock = mockClient(CloudFrontClient)

const OWNER = 'owner-token'
const FRIEND = 'friend-token'
const tokens: TokenEntry[] = [
  { hash: hashToken(OWNER), role: 'owner' },
  { hash: hashToken(FRIEND), role: 'friend' },
]

const TRIP = 'sf-jul-2026'
const NOW = new Date('2026-07-06T18:00:00.000Z')

const makeDeps = (over: Partial<TripsDeps> = {}): TripsDeps => ({
  ddb: DynamoDBDocumentClient.from(new DynamoDBClient({})),
  s3: new S3Client({}),
  lambda: new LambdaClient({}),
  cloudFront: new CloudFrontClient({}),
  loadTokens: async () => tokens,
  now: () => NOW,
  env: {
    ledgerTable: 'wos-ledger',
    webBucket: 'wos-blog',
    distributionId: 'E123EXAMPLE',
    publisherFn: 'WosWebStack-PublisherFn',
  },
  ...over,
})

const publishEvent = (token?: string) =>
  apiEvent({
    method: 'POST',
    path: `/v1/trips/${TRIP}/publish`,
    pathParameters: { tripId: TRIP },
    headers: token ? { authorization: `Bearer ${token}` } : {},
  })

const deleteEvent = (token?: string) =>
  apiEvent({
    method: 'DELETE',
    path: `/v1/trips/${TRIP}`,
    pathParameters: { tripId: TRIP },
    headers: token ? { authorization: `Bearer ${token}` } : {},
  })

const stateItem = (over: Record<string, unknown> = {}) => ({
  pk: `TRIP#${TRIP}`,
  sk: 'STATE',
  tripId: TRIP,
  name: 'SF · Jul 2026',
  startedAt: '2026-07-02T15:05:00.000Z',
  status: 'archived',
  ...over,
})

/** Mock a trips/index.json (or atlas/data.json) GET body the way the SDK streams it. */
const indexBody = (index: unknown) =>
  ({ transformToString: async () => JSON.stringify(index, null, 2) + '\n' }) as never

const ATLAS_KEY = 'atlas/data.json'
/** A minimal valid atlas/data.json with the trip under takedown plus one other. */
const atlasBody = (over: { trips?: unknown[]; strays?: unknown[] } = {}) =>
  indexBody({
    schema: 'atlas.v1',
    generatedAt: '2026-07-06T17:00:00.000Z',
    trips: over.trips ?? [
      { id: 'other-trip', name: 'Other · Jun 2026', status: 'archived', startedAt: '2026-06-01T09:00:00.000Z', endedAt: '2026-06-04T18:00:00.000Z', bbox: null, route: null, counts: { events: 3, photos: 0 } },
      { id: TRIP, name: 'SF · Jul 2026', status: 'archived', startedAt: '2026-07-02T15:05:00.000Z', endedAt: null, bbox: null, route: null, counts: { events: 5, photos: 1 } },
    ],
    strays: over.strays ?? [{ eventId: 'e-stray-1', type: 'note', t: '2026-07-02T15:06:00.000Z', coords: null, text: 'kept', asset: null, thumb: null }],
  })

const INDEX_ENTRY = {
  id: TRIP,
  name: 'SF · Jul 2026',
  startedAt: '2026-07-02T15:05:00.000Z',
  endedAt: null,
  status: 'archived',
}
const OTHER_ENTRY = {
  id: 'other-trip',
  name: 'Other · Jun 2026',
  startedAt: '2026-06-01T09:00:00.000Z',
  endedAt: '2026-06-04T18:00:00.000Z',
  status: 'archived',
}

beforeEach(() => {
  ddbMock.reset()
  s3Mock.reset()
  lambdaMock.reset()
  cloudFrontMock.reset()
  ddbMock.on(GetCommand).resolves({ Item: stateItem() })
  ddbMock.on(UpdateCommand).resolves({})
  s3Mock.on(ListObjectsV2Command).resolves({ Contents: [{ Key: `trips/${TRIP}/data.json` }] })
  s3Mock.on(DeleteObjectsCommand).resolves({})
  // No trips/index.json yet — the takedown must treat that as "not listed".
  s3Mock.on(GetObjectCommand).rejects(Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' }))
  s3Mock.on(PutObjectCommand).resolves({})
  lambdaMock.on(InvokeCommand).resolves({ StatusCode: 202 })
  cloudFrontMock.on(CreateInvalidationCommand).resolves({})
})

describe('POST /v1/trips/{tripId}/publish (PUBLISH_TRIGGER_PLAN)', () => {
  it('401s without a token; 403s a friend token — owner-only, like zones', async () => {
    const handler = createTripsHandler(makeDeps())
    expect((await handler(publishEvent())).statusCode).toBe(401)
    expect((await handler(publishEvent(FRIEND))).statusCode).toBe(403)
    expect(lambdaMock.commandCalls(InvokeCommand)).toHaveLength(0)
  })

  it('404s an unknown tripId (ledger GetItem miss) without invoking anything', async () => {
    ddbMock.on(GetCommand).resolves({})
    const handler = createTripsHandler(makeDeps())
    const result = await handler(publishEvent(OWNER))
    expect(result.statusCode).toBe(404)
    expect(lambdaMock.commandCalls(InvokeCommand)).toHaveLength(0)
  })

  it('202s the owner and async-invokes the publisher exactly once with {tripId}', async () => {
    const handler = createTripsHandler(makeDeps())
    const result = await handler(publishEvent(OWNER))
    expect(result.statusCode).toBe(202)
    expect(parseBody(result)).toMatchObject({ tripId: TRIP, status: 'publishing' })

    const invokes = lambdaMock.commandCalls(InvokeCommand)
    expect(invokes).toHaveLength(1)
    const input = invokes[0]!.args[0].input
    expect(input.FunctionName).toBe('WosWebStack-PublisherFn')
    expect(input.InvocationType).toBe('Event') // fire-and-forget: sharp runs minutes
    expect(JSON.parse(Buffer.from(input.Payload as Uint8Array).toString('utf8'))).toEqual({
      tripId: TRIP,
    })
  })

  it('un-hides: publish clears visibility back to visible and stamps the trigger time', async () => {
    ddbMock.on(GetCommand).resolves({ Item: stateItem({ visibility: 'hidden' }) })
    const handler = createTripsHandler(makeDeps())
    const result = await handler(publishEvent(OWNER))
    expect(result.statusCode).toBe(202)

    const update = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input
    expect(update.TableName).toBe('wos-ledger')
    expect(update.Key).toEqual({ pk: `TRIP#${TRIP}`, sk: 'STATE' })
    expect(update.ExpressionAttributeValues).toMatchObject({
      ':visible': 'visible',
      ':now': NOW.toISOString(),
    })
    expect(lambdaMock.commandCalls(InvokeCommand)).toHaveLength(1)
  })

  it('debounces: a second tap inside the cooldown is 202 but does NOT re-invoke', async () => {
    const recent = new Date(NOW.getTime() - (PUBLISH_COOLDOWN_SEC - 5) * 1000).toISOString()
    ddbMock.on(GetCommand).resolves({ Item: stateItem({ publishTriggeredAt: recent }) })
    const handler = createTripsHandler(makeDeps())
    const result = await handler(publishEvent(OWNER))
    expect(result.statusCode).toBe(202)
    expect(parseBody(result)).toMatchObject({ tripId: TRIP, status: 'publishing', debounced: true })
    expect(lambdaMock.commandCalls(InvokeCommand)).toHaveLength(0)
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0)
  })

  it('invokes again once the cooldown has elapsed', async () => {
    const stale = new Date(NOW.getTime() - (PUBLISH_COOLDOWN_SEC + 5) * 1000).toISOString()
    ddbMock.on(GetCommand).resolves({ Item: stateItem({ publishTriggeredAt: stale }) })
    const handler = createTripsHandler(makeDeps())
    expect((await handler(publishEvent(OWNER))).statusCode).toBe(202)
    expect(lambdaMock.commandCalls(InvokeCommand)).toHaveLength(1)
  })

  it('a HIDDEN trip bypasses the cooldown: re-publish always un-hides and invokes', async () => {
    // publish → unpublish → re-publish inside 30 s: the debounce would return
    // "publishing" while leaving the trip hidden forever (the in-flight
    // publish it defers to sees hidden and performs a takedown instead).
    const recent = new Date(NOW.getTime() - 10 * 1000).toISOString()
    ddbMock
      .on(GetCommand)
      .resolves({ Item: stateItem({ visibility: 'hidden', publishTriggeredAt: recent }) })
    const handler = createTripsHandler(makeDeps())
    const result = await handler(publishEvent(OWNER))
    expect(result.statusCode).toBe(202)
    expect(parseBody(result)).toMatchObject({ tripId: TRIP, status: 'publishing' })
    expect((parseBody(result) as Record<string, unknown>).debounced).toBeUndefined()

    const update = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input
    expect(update.ExpressionAttributeValues).toMatchObject({ ':visible': 'visible' })
    expect(lambdaMock.commandCalls(InvokeCommand)).toHaveLength(1)
  })

  describe('a deleted trip (trip_delete)', () => {
    const deleted = stateItem({ visibility: 'hidden', deletedAt: '2026-07-06T17:00:00.000Z' })

    it('410s with no ledger write and no invoke', async () => {
      ddbMock.on(GetCommand).resolves({ Item: deleted })
      const result = await createTripsHandler(makeDeps())(publishEvent(OWNER))
      expect(result.statusCode).toBe(410)
      expect(parseBody(result)).toEqual({ error: 'this trip was deleted' })
      expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0)
      expect(lambdaMock.commandCalls(InvokeCommand)).toHaveLength(0)
    })

    it('410s inside the cooldown too', async () => {
      const recent = new Date(NOW.getTime() - 10 * 1000).toISOString()
      ddbMock.on(GetCommand).resolves({ Item: { ...deleted, visibility: 'visible', publishTriggeredAt: recent } })
      expect((await createTripsHandler(makeDeps())(publishEvent(OWNER))).statusCode).toBe(410)
    })

    it('un-hides only a trip without a tombstone, so a delete that lands after the read still wins', async () => {
      ddbMock
        .on(UpdateCommand)
        .rejects(Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' }))
      const result = await createTripsHandler(makeDeps())(publishEvent(OWNER))
      expect(result.statusCode).toBe(410)
      expect(parseBody(result)).toEqual({ error: 'this trip was deleted' })
      expect(ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input.ConditionExpression).toBe(
        'attribute_not_exists(deletedAt)',
      )
      expect(lambdaMock.commandCalls(InvokeCommand)).toHaveLength(0)
    })

    it('a failing un-hide write is a 500, not a 410', async () => {
      ddbMock.on(UpdateCommand).rejects(new Error('throttled'))
      expect((await createTripsHandler(makeDeps())(publishEvent(OWNER))).statusCode).toBe(500)
    })

    it('releases a held trip only when no tombstone landed after the read', async () => {
      ddbMock.on(GetCommand).resolves({ Item: stateItem({ status: 'live', publishWhileLive: false }) })
      ddbMock
        .on(UpdateCommand)
        .rejects(Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' }))
      const result = await createTripsHandler(makeDeps())(publishEvent(OWNER))
      expect(result.statusCode).toBe(410)
      const update = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input
      expect(update.UpdateExpression).toContain('holdReleasedAt = if_not_exists(holdReleasedAt, :now)')
      expect(update.ConditionExpression).toBe('attribute_not_exists(deletedAt)')
      expect(lambdaMock.commandCalls(InvokeCommand)).toHaveLength(0)
    })
  })

  describe('a trip held until it ends (publishWhileLive false)', () => {
    const recent = new Date(NOW.getTime() - 10 * 1000).toISOString()
    const held = { status: 'live', publishWhileLive: false }

    it('releases the hold inside the cooldown and invokes the publisher', async () => {
      ddbMock.on(GetCommand).resolves({ Item: stateItem({ ...held, publishTriggeredAt: recent }) })
      const result = await createTripsHandler(makeDeps())(publishEvent(OWNER))
      expect(result.statusCode).toBe(202)
      expect(parseBody(result)).toEqual({ tripId: TRIP, status: 'publishing' })

      const update = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input
      expect(update.UpdateExpression).toContain('holdReleasedAt = if_not_exists(holdReleasedAt, :now)')
      expect(update.ExpressionAttributeValues).toMatchObject({ ':now': NOW.toISOString() })
      expect(lambdaMock.commandCalls(InvokeCommand)).toHaveLength(1)
    })

    it('releases a trip that is both held and hidden', async () => {
      ddbMock.on(GetCommand).resolves({ Item: stateItem({ ...held, visibility: 'hidden' }) })
      await createTripsHandler(makeDeps())(publishEvent(OWNER))
      const update = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input
      expect(update.UpdateExpression).toContain('holdReleasedAt')
      expect(update.ExpressionAttributeValues).toMatchObject({ ':visible': 'visible' })
    })

    it.each([
      ['an ordinary trip', {}],
      ['a held trip that has ended', { ...held, endedAt: '2026-07-06T17:00:00.000Z' }],
      ['a released trip', { ...held, holdReleasedAt: '2026-07-06T17:00:00.000Z' }],
    ])('leaves holdReleasedAt unset for %s', async (_, over) => {
      ddbMock.on(GetCommand).resolves({ Item: stateItem(over) })
      await createTripsHandler(makeDeps())(publishEvent(OWNER))
      const update = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input
      expect(update.UpdateExpression).not.toContain('holdReleasedAt')
    })

    it('debounces a released trip like any other', async () => {
      ddbMock.on(GetCommand).resolves({
        Item: stateItem({ ...held, holdReleasedAt: recent, publishTriggeredAt: recent }),
      })
      const result = await createTripsHandler(makeDeps())(publishEvent(OWNER))
      expect(parseBody(result)).toMatchObject({ debounced: true })
      expect(lambdaMock.commandCalls(InvokeCommand)).toHaveLength(0)
    })

    it('reads STATE consistently, so a hold stored a moment ago is released', async () => {
      ddbMock.on(GetCommand).resolves({ Item: stateItem(held) })
      await createTripsHandler(makeDeps())(publishEvent(OWNER))
      expect(ddbMock.commandCalls(GetCommand)[0]!.args[0].input).toMatchObject({
        Key: { pk: `TRIP#${TRIP}`, sk: 'STATE' },
        ConsistentRead: true,
      })
    })
  })
})

describe('DELETE /v1/trips/{tripId} (UNPUBLISH_PLAN — hide, don’t delete)', () => {
  it('401s without a token; 403s a friend token', async () => {
    const handler = createTripsHandler(makeDeps())
    expect((await handler(deleteEvent())).statusCode).toBe(401)
    expect((await handler(deleteEvent(FRIEND))).statusCode).toBe(403)
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0)
  })

  it('404s an unknown tripId', async () => {
    ddbMock.on(GetCommand).resolves({})
    const handler = createTripsHandler(makeDeps())
    expect((await handler(deleteEvent(OWNER))).statusCode).toBe(404)
  })

  it('sets visibility=hidden, empties trips/<id>/*, and invalidates ONE wildcard path', async () => {
    s3Mock
      .on(ListObjectsV2Command)
      .resolvesOnce({
        Contents: [{ Key: `trips/${TRIP}/data.json` }, { Key: `trips/${TRIP}/live.json` }],
        NextContinuationToken: 'more',
      })
      .resolvesOnce({ Contents: [{ Key: `trips/${TRIP}/assets/e1.jpg` }] })

    const handler = createTripsHandler(makeDeps())
    const result = await handler(deleteEvent(OWNER))
    expect(result.statusCode).toBe(202)
    expect(parseBody(result)).toMatchObject({ tripId: TRIP, status: 'hidden' })

    const update = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input
    expect(update.Key).toEqual({ pk: `TRIP#${TRIP}`, sk: 'STATE' })
    expect(update.ExpressionAttributeValues).toMatchObject({ ':hidden': 'hidden' })

    // paginated list + one batch delete per page, all under trips/<id>/
    const lists = s3Mock.commandCalls(ListObjectsV2Command)
    expect(lists[0]!.args[0].input).toMatchObject({ Bucket: 'wos-blog', Prefix: `trips/${TRIP}/` })
    const deletes = s3Mock.commandCalls(DeleteObjectsCommand)
    expect(deletes).toHaveLength(2)
    expect(deletes[1]!.args[0].input.Delete?.Objects).toEqual([
      { Key: `trips/${TRIP}/assets/e1.jpg` },
    ])

    // exactly ONE invalidation, exactly ONE path, the single wildcard (§16.5:
    // one path rides the free tier; per-object paths bill $0.005 each)
    const invalidations = cloudFrontMock.commandCalls(CreateInvalidationCommand)
    expect(invalidations).toHaveLength(1)
    const batch = invalidations[0]!.args[0].input
    expect(batch.DistributionId).toBe('E123EXAMPLE')
    expect(batch.InvalidationBatch?.Paths).toEqual({
      Quantity: 1,
      Items: [`/trips/${TRIP}/*`],
    })
  })

  it('removes the trip from trips/index.json — the listing lives outside the swept prefix', async () => {
    // key the index GET so it does not also answer the atlas GET (that stays
    // NoSuchKey from beforeEach → no atlas write here)
    s3Mock
      .on(GetObjectCommand, { Bucket: 'wos-blog', Key: 'trips/index.json' })
      .resolves({ Body: indexBody({ trips: [OTHER_ENTRY, INDEX_ENTRY] }) })
    const handler = createTripsHandler(makeDeps())
    expect((await handler(deleteEvent(OWNER))).statusCode).toBe(202)

    const puts = s3Mock.commandCalls(PutObjectCommand)
    expect(puts).toHaveLength(1)
    const put = puts[0]!.args[0].input
    expect(put).toMatchObject({
      Bucket: 'wos-blog',
      Key: 'trips/index.json',
      ContentType: 'application/json',
      CacheControl: 'public, max-age=30',
    })
    // same pretty-printed + trailing-newline shape the publisher writes
    expect(put.Body).toBe(JSON.stringify({ trips: [OTHER_ENTRY] }, null, 2) + '\n')
  })

  it('removes the trip from the homepage atlas too — else the public homepage keeps showing it', async () => {
    // Cross-feature (publish/unpublish × atlas homepage): the atlas lives
    // outside the swept trips/<id>/ prefix, so a taken-down trip would keep its
    // name/route/bbox on the fully-public homepage. Removal is a CONDITIONAL
    // write (If-Match on the read ETag) so it can never revert the
    // live-publisher's concurrent strays rewrite.
    s3Mock
      .on(GetObjectCommand, { Bucket: 'wos-blog', Key: ATLAS_KEY })
      .resolves({ ETag: '"atlas-v1"', Body: atlasBody() })
    const handler = createTripsHandler(makeDeps())
    expect((await handler(deleteEvent(OWNER))).statusCode).toBe(202)

    const atlasPut = s3Mock
      .commandCalls(PutObjectCommand)
      .find((c) => c.args[0].input.Key === ATLAS_KEY)
    expect(atlasPut).toBeDefined()
    const input = atlasPut!.args[0].input
    // conditional on the read ETag (optimistic concurrency, not a blind overwrite)
    expect(input.IfMatch).toBe('"atlas-v1"')
    expect(input).toMatchObject({ ContentType: 'application/json', CacheControl: 'public, max-age=30' })
    const written = JSON.parse(input.Body as string) as {
      trips: { id: string }[]
      strays: { eventId: string }[]
    }
    // the taken-down trip is gone; the other trip AND the strays half survive
    expect(written.trips.map((t) => t.id)).toEqual(['other-trip'])
    expect(written.strays.map((s) => s.eventId)).toEqual(['e-stray-1'])
  })

  it('leaves the atlas alone when the trip is not on it (absent, corrupt, or already gone)', async () => {
    // absent atlas → NoSuchKey default → no write
    const handler = createTripsHandler(makeDeps())
    expect((await handler(deleteEvent(OWNER))).statusCode).toBe(202)
    expect(
      s3Mock.commandCalls(PutObjectCommand).filter((c) => c.args[0].input.Key === ATLAS_KEY),
    ).toHaveLength(0)

    // atlas present but this trip already removed → no write
    s3Mock.reset()
    ddbMock.on(GetCommand).resolves({ Item: stateItem() })
    ddbMock.on(UpdateCommand).resolves({})
    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [] })
    s3Mock.on(DeleteObjectsCommand).resolves({})
    s3Mock.on(GetObjectCommand).rejects(Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' }))
    s3Mock
      .on(GetObjectCommand, { Bucket: 'wos-blog', Key: ATLAS_KEY })
      .resolves({ ETag: '"a"', Body: atlasBody({ trips: [] }) })
    s3Mock.on(PutObjectCommand).resolves({})
    cloudFrontMock.on(CreateInvalidationCommand).resolves({})
    expect((await handler(deleteEvent(OWNER))).statusCode).toBe(202)
    expect(
      s3Mock.commandCalls(PutObjectCommand).filter((c) => c.args[0].input.Key === ATLAS_KEY),
    ).toHaveLength(0)
  })

  it('leaves trips/index.json alone when the trip is not listed (and when absent)', async () => {
    const handler = createTripsHandler(makeDeps())
    expect((await handler(deleteEvent(OWNER))).statusCode).toBe(202) // NoSuchKey default
    s3Mock.on(GetObjectCommand).resolves({ Body: indexBody({ trips: [OTHER_ENTRY] }) })
    expect((await handler(deleteEvent(OWNER))).statusCode).toBe(202)
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0)
  })

  it('a corrupt trips/index.json never blocks the takedown', async () => {
    s3Mock
      .on(GetObjectCommand)
      .resolves({ Body: { transformToString: async () => 'not json{' } as never })
    const handler = createTripsHandler(makeDeps())
    expect((await handler(deleteEvent(OWNER))).statusCode).toBe(202)
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0)
    expect(cloudFrontMock.commandCalls(CreateInvalidationCommand)).toHaveLength(1)
  })

  it('retries a DELETE that failed mid-way: hidden flag already set → sweep + invalidation still run', async () => {
    // First DELETE wrote visibility=hidden, then the sweep 500'd — no
    // takedownCompletedAt stamp. The retry must NOT short-circuit: the page
    // files and CloudFront cache are still live.
    ddbMock.on(GetCommand).resolves({ Item: stateItem({ visibility: 'hidden' }) })
    const handler = createTripsHandler(makeDeps())
    const result = await handler(deleteEvent(OWNER))
    expect(result.statusCode).toBe(202)
    expect(parseBody(result)).toMatchObject({ tripId: TRIP, status: 'hidden', alreadyHidden: true })

    expect(s3Mock.commandCalls(DeleteObjectsCommand)).toHaveLength(1)
    expect(cloudFrontMock.commandCalls(CreateInvalidationCommand)).toHaveLength(1)
    // the only ledger write is the completion stamp — hiddenAt is not re-stamped
    const updates = ddbMock.commandCalls(UpdateCommand)
    expect(updates).toHaveLength(1)
    expect(updates[0]!.args[0].input.UpdateExpression).toContain('takedownCompletedAt')
    expect(updates[0]!.args[0].input.UpdateExpression).not.toContain('hiddenAt')
  })

  it('re-sweeps residuals resurrected by an in-flight publish, even after a completed takedown', async () => {
    ddbMock.on(GetCommand).resolves({
      Item: stateItem({ visibility: 'hidden', takedownCompletedAt: '2026-07-06T17:00:00.000Z' }),
    })
    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [{ Key: `trips/${TRIP}/data.json` }] })
    const handler = createTripsHandler(makeDeps())
    expect((await handler(deleteEvent(OWNER))).statusCode).toBe(202)
    expect(s3Mock.commandCalls(DeleteObjectsCommand)).toHaveLength(1)
    expect(cloudFrontMock.commandCalls(CreateInvalidationCommand)).toHaveLength(1)
  })

  it('is idempotent: a completed takedown with nothing left repeats quietly — no invalidation storm', async () => {
    ddbMock.on(GetCommand).resolves({
      Item: stateItem({ visibility: 'hidden', takedownCompletedAt: '2026-07-06T17:00:00.000Z' }),
    })
    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [] })
    const handler = createTripsHandler(makeDeps())
    const result = await handler(deleteEvent(OWNER))
    expect(result.statusCode).toBe(202)
    expect(parseBody(result)).toMatchObject({ tripId: TRIP, status: 'hidden', alreadyHidden: true })
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0)
    expect(s3Mock.commandCalls(DeleteObjectsCommand)).toHaveLength(0)
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0)
    expect(cloudFrontMock.commandCalls(CreateInvalidationCommand)).toHaveLength(0)
  })

  it('stamps takedownCompletedAt only after the sweep and invalidation succeed', async () => {
    const handler = createTripsHandler(makeDeps())
    expect((await handler(deleteEvent(OWNER))).statusCode).toBe(202)
    const updates = ddbMock.commandCalls(UpdateCommand)
    expect(updates).toHaveLength(2) // hidden flag first, completion stamp last
    expect(updates[0]!.args[0].input.ExpressionAttributeValues).toMatchObject({
      ':hidden': 'hidden',
    })
    expect(updates[1]!.args[0].input.UpdateExpression).toContain('takedownCompletedAt')
  })

  it('does not stamp completion when the invalidation throws — the retry redoes the work', async () => {
    cloudFrontMock.on(CreateInvalidationCommand).rejects(new Error('throttled'))
    const handler = createTripsHandler(makeDeps())
    expect((await handler(deleteEvent(OWNER))).statusCode).toBe(500)
    const updates = ddbMock.commandCalls(UpdateCommand)
    expect(updates).toHaveLength(1) // only the hidden flag — no completion stamp
    expect(JSON.stringify(updates[0]!.args[0].input)).not.toContain('takedownCompletedAt')
  })

  it('fails the takedown when DeleteObjects reports per-key Errors — 500, no completion stamp', async () => {
    // Quiet-mode DeleteObjects resolves even when keys fail: failures arrive
    // ONLY in the response Errors array. Treating them as deleted would stamp
    // takedownCompletedAt with objects still public, and the alreadyHidden
    // retry path would then never re-attempt those keys.
    s3Mock.on(DeleteObjectsCommand).resolves({
      Errors: [
        { Key: `trips/${TRIP}/data.json`, Code: 'InternalError', Message: 'Please try again.' },
      ],
    })
    const handler = createTripsHandler(makeDeps())
    expect((await handler(deleteEvent(OWNER))).statusCode).toBe(500)
    // the sweep failed → nothing downstream runs: no invalidation, no stamp
    expect(cloudFrontMock.commandCalls(CreateInvalidationCommand)).toHaveLength(0)
    const updates = ddbMock.commandCalls(UpdateCommand)
    expect(updates).toHaveLength(1) // only the hidden flag
    expect(JSON.stringify(updates[0]!.args[0].input)).not.toContain('takedownCompletedAt')
  })

  it('clears CloudFront before it edits the listings, so a listing failure leaves no cached photos', async () => {
    s3Mock
      .on(GetObjectCommand, { Bucket: 'wos-blog', Key: ATLAS_KEY })
      .rejects(Object.assign(new Error('denied'), { name: 'AccessDenied' }))
    const handler = createTripsHandler(makeDeps())
    expect((await handler(deleteEvent(OWNER))).statusCode).toBe(500)
    expect(cloudFrontMock.commandCalls(CreateInvalidationCommand)).toHaveLength(1)
    // not complete: the retry edits the listings
    expect(JSON.stringify(ddbMock.commandCalls(UpdateCommand).map((c) => c.args[0].input))).not.toContain(
      'takedownCompletedAt',
    )
  })

  it('hiding a LIVE trip hides the page only — no trip_end, capture continues', async () => {
    // Takedown is a web-visibility verb, not a trip-lifecycle verb (owner
    // decision, 2026-07-06): status stays 'live', nothing is produced to the
    // bus, and the live-publisher's guard keeps the page down while events
    // keep flowing to the archive + graph.
    ddbMock.on(GetCommand).resolves({ Item: stateItem({ status: 'live' }) })
    const handler = createTripsHandler(makeDeps())
    const result = await handler(deleteEvent(OWNER))
    expect(result.statusCode).toBe(202)
    const update = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input
    // only the visibility overlay is touched — never the lifecycle status
    expect(update.UpdateExpression).not.toContain('#st')
    expect(JSON.stringify(update.ExpressionAttributeValues)).not.toContain('archived')
    expect(lambdaMock.commandCalls(InvokeCommand)).toHaveLength(0)
  })

  it('still sweeps a deleted trip: the page, one wildcard invalidation, the listings', async () => {
    // the tombstone hid the trip; no takedown has completed for it yet
    ddbMock.on(GetCommand).resolves({
      Item: stateItem({ visibility: 'hidden', deletedAt: '2026-07-06T17:00:00.000Z' }),
    })
    s3Mock.on(GetObjectCommand, { Bucket: 'wos-blog', Key: ATLAS_KEY }).resolves({ Body: atlasBody(), ETag: '"a1"' })
    const handler = createTripsHandler(makeDeps())
    const result = await handler(deleteEvent(OWNER))
    expect(result.statusCode).toBe(202)
    expect(parseBody(result)).toMatchObject({ tripId: TRIP, status: 'hidden', alreadyHidden: true })
    expect(s3Mock.commandCalls(DeleteObjectsCommand)).toHaveLength(1)
    expect(cloudFrontMock.commandCalls(CreateInvalidationCommand)[0]!.args[0].input.InvalidationBatch?.Paths).toEqual({
      Quantity: 1,
      Items: [`/trips/${TRIP}/*`],
    })
    const atlasPut = s3Mock.commandCalls(PutObjectCommand).find((c) => c.args[0].input.Key === ATLAS_KEY)
    expect(JSON.parse(atlasPut!.args[0].input.Body as string).trips.map((t: { id: string }) => t.id)).toEqual([
      'other-trip',
    ])
    // the tombstone stays; only the completion stamp is written
    const updates = ddbMock.commandCalls(UpdateCommand).map((c) => c.args[0].input.UpdateExpression)
    expect(updates).toEqual(['SET takedownCompletedAt = :now'])
  })
})

describe('method guard', () => {
  it('anything but POST-publish/DELETE is 405', async () => {
    const handler = createTripsHandler(makeDeps())
    const result = await handler(
      apiEvent({
        method: 'GET',
        path: `/v1/trips/${TRIP}`,
        pathParameters: { tripId: TRIP },
        headers: { authorization: `Bearer ${OWNER}` },
      }),
    )
    expect(result.statusCode).toBe(405)
  })

  it('a missing tripId path parameter is a 404, not a crash', async () => {
    const handler = createTripsHandler(makeDeps())
    const result = await handler(
      apiEvent({
        method: 'POST',
        path: '/v1/trips//publish',
        headers: { authorization: `Bearer ${OWNER}` },
      }),
    )
    expect(result.statusCode).toBe(404)
  })
})
