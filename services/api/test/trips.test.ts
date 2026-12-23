import { beforeEach, describe, expect, it } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import { DynamoDBDocumentClient, GetCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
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
    archiveBucket: 'wos-archive',
  },
  ...over,
})

const publishEvent = (token?: string) =>
  apiEvent({
    method: 'POST',
    path: `/v1/trips/${TRIP}/publish`,
    routeKey: 'POST /v1/trips/{tripId}/publish',
    pathParameters: { tripId: TRIP },
    headers: token ? { authorization: `Bearer ${token}` } : {},
  })

const deleteEvent = (token?: string) =>
  apiEvent({
    method: 'DELETE',
    path: `/v1/trips/${TRIP}`,
    routeKey: 'DELETE /v1/trips/{tripId}',
    pathParameters: { tripId: TRIP },
    headers: token ? { authorization: `Bearer ${token}` } : {},
  })

const listEvent = (token?: string) =>
  apiEvent({
    method: 'GET',
    path: '/v1/trips',
    routeKey: 'GET /v1/trips',
    headers: token ? { authorization: `Bearer ${token}` } : {},
  })

const getEvent = (token?: string) =>
  apiEvent({
    method: 'GET',
    path: `/v1/trips/${TRIP}`,
    routeKey: 'GET /v1/trips/{tripId}',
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
      .resolves({ ETag: '"index-v1"', Body: indexBody({ trips: [OTHER_ENTRY, INDEX_ENTRY] }) })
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
      // conditional on the version read, as the publishers write the file
      IfMatch: '"index-v1"',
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

  type StoredList = { trips: { id: string }[] }
  /**
   * trips/index.json or atlas/data.json as S3 keeps it: every write gives the
   * file a new ETag, and a write whose If-Match names an older one is refused
   * with `refusal`. `afterRead` runs after each read, where another writer
   * would come in between.
   */
  const storedList = (
    key: string,
    initial: StoredList,
    { refusal = 'PreconditionFailed', afterRead }: { refusal?: string; afterRead?: () => void } = {},
  ) => {
    let version = 1
    const file = {
      list: initial,
      write: (list: StoredList) => {
        file.list = list
        version += 1
      },
    }
    s3Mock.on(GetObjectCommand, { Key: key }).callsFake(() => {
      const read = { ETag: `"v${version}"`, Body: indexBody(file.list) }
      afterRead?.()
      return read
    })
    s3Mock.on(PutObjectCommand, { Key: key }).callsFake((input: { Body: string; IfMatch?: string }) => {
      if (input.IfMatch !== undefined && input.IfMatch !== `"v${version}"`) {
        throw Object.assign(new Error(refusal), { name: refusal })
      }
      file.write(JSON.parse(input.Body) as StoredList)
      return {}
    })
    return file
  }

  const writesOf = (key: string) =>
    s3Mock.commandCalls(PutObjectCommand).filter((call) => call.args[0].input.Key === key)
  /** The writes that mark the takedown as complete. */
  const stamps = () =>
    ddbMock
      .commandCalls(UpdateCommand)
      .filter((call) => call.args[0].input.UpdateExpression?.includes('takedownCompletedAt'))

  it.each([
    ['trips/index.json', 'PreconditionFailed'],
    ['trips/index.json', 'ConditionalRequestConflict'],
    [ATLAS_KEY, 'PreconditionFailed'],
    [ATLAS_KEY, 'ConditionalRequestConflict'],
  ])('keeps what another writer adds to %s between the read and the write (%s)', async (key, refusal) => {
    let rivals = 1
    const file = storedList(key, { trips: [OTHER_ENTRY, INDEX_ENTRY] }, {
      refusal,
      afterRead: () => {
        if (rivals-- > 0) file.write({ trips: [{ ...OTHER_ENTRY, id: 'new-trip' }, ...file.list.trips] })
      },
    })
    const handler = createTripsHandler(makeDeps())
    expect((await handler(deleteEvent(OWNER))).statusCode).toBe(202)
    expect(file.list.trips.map((trip) => trip.id)).toEqual(['new-trip', 'other-trip'])
  })

  it.each(['trips/index.json', ATLAS_KEY])(
    'answers 500 without the completion stamp when its write of %s keeps losing, and a retry finishes',
    async (key) => {
      let contested = true
      const file = storedList(key, { trips: [OTHER_ENTRY, INDEX_ENTRY] }, {
        afterRead: () => {
          if (contested) file.write(file.list)
        },
      })
      const handler = createTripsHandler(makeDeps())
      expect((await handler(deleteEvent(OWNER))).statusCode).toBe(500)
      expect(writesOf(key)).toHaveLength(3)
      expect(stamps()).toHaveLength(0)

      contested = false
      ddbMock.on(GetCommand).resolves({ Item: stateItem({ visibility: 'hidden' }) })
      expect((await handler(deleteEvent(OWNER))).statusCode).toBe(202)
      expect(file.list.trips.map((trip) => trip.id)).toEqual(['other-trip'])
      expect(stamps()).toHaveLength(1)
    },
  )

  it.each(['trips/index.json', ATLAS_KEY])(
    'answers 500 without the completion stamp when S3 refuses the write of %s for another reason',
    async (key) => {
      storedList(key, { trips: [OTHER_ENTRY, INDEX_ENTRY] })
      s3Mock
        .on(PutObjectCommand, { Key: key })
        .rejects(Object.assign(new Error('Please reduce your request rate.'), { name: 'SlowDown' }))
      const handler = createTripsHandler(makeDeps())
      expect((await handler(deleteEvent(OWNER))).statusCode).toBe(500)
      expect(writesOf(key)).toHaveLength(1)
      expect(stamps()).toHaveLength(0)
    },
  )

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

/** A STATE row with the fields the writers keep beside the ones the trip list reads. */
const fullRow = (tripId: string, over: Record<string, unknown> = {}) => ({
  pk: `TRIP#${tripId}`,
  sk: 'STATE',
  tripId,
  name: `Trip ${tripId}`,
  status: 'archived',
  startedAt: '2026-07-02T15:05:00.000Z',
  tz: -420,
  summary: 'Fog, then sun.',
  lastEventId: 'e-9',
  lastGeoLat: 37.8,
  lastGeoLon: -122.4,
  count_Geo: 120,
  publishTriggeredAt: '2026-07-06T17:00:00.000Z',
  ...over,
})

const RELEASED = '2026-07-05T00:00:00.000Z'
const ENDED = '2026-07-06T17:00:00.000Z'

const tripIdsOf = (result: { body?: string }) =>
  (parseBody(result).trips as { tripId: string }[]).map((trip) => trip.tripId)

describe('GET /v1/trips (the owner trip list)', () => {
  it('401s without a token and 403s a friend token, without reading the ledger', async () => {
    const handler = createTripsHandler(makeDeps())
    expect((await handler(listEvent())).statusCode).toBe(401)
    const friend = await handler(listEvent(FRIEND))
    expect(friend.statusCode).toBe(403)
    expect(parseBody(friend)).toEqual({ error: 'trips are owner-only' })
    expect(ddbMock.commandCalls(ScanCommand)).toHaveLength(0)
  })

  it('lists every trip the ledger has started, newest start first, with only the listed fields', async () => {
    ddbMock
      .on(ScanCommand)
      .resolvesOnce({
        Items: [
          fullRow('jun-trip', { name: 'Jun', startedAt: '2026-06-01T09:00:00.000Z', endedAt: '2026-06-04T18:00:00.000Z' }),
        ],
        LastEvaluatedKey: { pk: 'TRIP#jun-trip', sk: 'STATE' },
      })
      .resolvesOnce({
        Items: [
          fullRow('jul-trip', {
            name: 'Jul',
            visibility: 'hidden',
            hiddenAt: '2026-07-06T12:00:00.000Z',
            takedownCompletedAt: '2026-07-06T12:00:05.000Z',
          }),
          fullRow('aug-trip', { name: 'Aug', status: 'live', startedAt: '2026-08-01T14:00:00.000Z', publishWhileLive: false }),
        ],
      })

    const result = await createTripsHandler(makeDeps())(listEvent(OWNER))
    expect(result.statusCode).toBe(200)
    expect(parseBody(result)).toEqual({
      trips: [
        { tripId: 'aug-trip', name: 'Aug', startedAt: '2026-08-01T14:00:00.000Z', endedAt: null, status: 'live', withheld: 'held', holdReleasedAt: null },
        { tripId: 'jul-trip', name: 'Jul', startedAt: '2026-07-02T15:05:00.000Z', endedAt: null, status: 'archived', withheld: 'hidden', holdReleasedAt: null },
        { tripId: 'jun-trip', name: 'Jun', startedAt: '2026-06-01T09:00:00.000Z', endedAt: '2026-06-04T18:00:00.000Z', status: 'archived', withheld: null, holdReleasedAt: null },
      ],
    })
    expect(ddbMock.commandCalls(ScanCommand).map((call) => call.args[0].input.TableName)).toEqual([
      'wos-ledger',
      'wos-ledger',
    ])
    // a read: nothing written, nothing published
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0)
    expect(lambdaMock.commandCalls(InvokeCommand)).toHaveLength(0)
  })

  it('orders by the time each trip started, whatever offset its start was written with', async () => {
    ddbMock.on(ScanCommand).resolves({
      Items: [
        fullRow('utc-1am', { startedAt: '2026-07-03T01:00:00.000Z' }),
        fullRow('pdt-11pm', { startedAt: '2026-07-02T23:30:00-07:00' }), // 06:30 UTC on Jul 3
        fullRow('b-same', { startedAt: '2026-06-01T09:00:00.000Z' }),
        fullRow('a-same', { startedAt: '2026-06-01T09:00:00.000Z' }),
      ],
    })
    const result = await createTripsHandler(makeDeps())(listEvent(OWNER))
    expect(tripIdsOf(result)).toEqual(['pdt-11pm', 'utc-1am', 'a-same', 'b-same'])
  })

  it('leaves out a deleted trip and a trip whose trip_start is not stored', async () => {
    ddbMock.on(ScanCommand).resolves({
      Items: [
        fullRow('kept'),
        fullRow('deleted', { visibility: 'hidden', deletedAt: ENDED }),
        { tripId: 'deleted-unseen', visibility: 'hidden', deletedAt: ENDED },
        { tripId: 'early', lastEventId: 'e-1', count_Geo: 12 },
      ],
    })
    expect(tripIdsOf(await createTripsHandler(makeDeps())(listEvent(OWNER)))).toEqual(['kept'])
  })

  it.each([
    { trip: 'an ordinary trip', over: {}, withheld: null, holdReleasedAt: null },
    { trip: 'a hidden trip', over: { visibility: 'hidden' }, withheld: 'hidden', holdReleasedAt: null },
    { trip: 'a trip published again', over: { visibility: 'visible' }, withheld: null, holdReleasedAt: null },
    { trip: 'a held trip', over: { status: 'live', publishWhileLive: false }, withheld: 'held', holdReleasedAt: null },
    {
      trip: 'a released trip',
      over: { status: 'live', publishWhileLive: false, holdReleasedAt: RELEASED },
      withheld: null,
      holdReleasedAt: RELEASED,
    },
    { trip: 'a held trip that ended', over: { publishWhileLive: false, endedAt: ENDED }, withheld: null, holdReleasedAt: null },
    {
      trip: 'a held trip that is also hidden',
      over: { status: 'live', publishWhileLive: false, visibility: 'hidden' },
      withheld: 'hidden',
      holdReleasedAt: null,
    },
  ])('gives $trip withheld $withheld', async ({ over, withheld, holdReleasedAt }) => {
    ddbMock.on(ScanCommand).resolves({ Items: [fullRow(TRIP, over)] })
    const result = await createTripsHandler(makeDeps())(listEvent(OWNER))
    expect(parseBody(result).trips).toEqual([expect.objectContaining({ tripId: TRIP, withheld, holdReleasedAt })])
  })

  it('names a trip without a name by its id, and reads any status but live as archived', async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [fullRow(TRIP, { name: undefined, status: undefined })] })
    const result = await createTripsHandler(makeDeps())(listEvent(OWNER))
    expect(parseBody(result).trips).toEqual([expect.objectContaining({ name: TRIP, status: 'archived' })])
  })

  it('gives an empty list for a ledger without trips', async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [] })
    const result = await createTripsHandler(makeDeps())(listEvent(OWNER))
    expect(result.statusCode).toBe(200)
    expect(parseBody(result)).toEqual({ trips: [] })
  })

  it('answers 500 when the ledger cannot be read', async () => {
    ddbMock.on(ScanCommand).rejects(new Error('throttled'))
    expect((await createTripsHandler(makeDeps())(listEvent(OWNER))).statusCode).toBe(500)
  })
})

describe('GET /v1/trips/{tripId}', () => {
  it('401s without a token and 403s a friend token, without reading the ledger', async () => {
    const handler = createTripsHandler(makeDeps())
    expect((await handler(getEvent())).statusCode).toBe(401)
    expect((await handler(getEvent(FRIEND))).statusCode).toBe(403)
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0)
  })

  it('gives the owner the trip with only the listed fields, from a consistent read', async () => {
    ddbMock.on(GetCommand).resolves({
      Item: fullRow(TRIP, { name: 'SF · Jul 2026', status: 'live', publishWhileLive: false, holdReleasedAt: RELEASED }),
    })
    const result = await createTripsHandler(makeDeps())(getEvent(OWNER))
    expect(result.statusCode).toBe(200)
    expect(parseBody(result)).toEqual({
      tripId: TRIP,
      name: 'SF · Jul 2026',
      startedAt: '2026-07-02T15:05:00.000Z',
      endedAt: null,
      status: 'live',
      withheld: null,
      holdReleasedAt: RELEASED,
    })
    // a release the owner made a moment ago is in the answer
    expect(ddbMock.commandCalls(GetCommand)[0]!.args[0].input).toMatchObject({
      TableName: 'wos-ledger',
      Key: { pk: `TRIP#${TRIP}`, sk: 'STATE' },
      ConsistentRead: true,
    })
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0)
    expect(lambdaMock.commandCalls(InvokeCommand)).toHaveLength(0)
  })

  it('reads hidden for a held trip the owner also hid, and no release', async () => {
    ddbMock.on(GetCommand).resolves({
      Item: fullRow(TRIP, { status: 'live', publishWhileLive: false, visibility: 'hidden' }),
    })
    const result = await createTripsHandler(makeDeps())(getEvent(OWNER))
    expect(parseBody(result)).toMatchObject({ withheld: 'hidden', holdReleasedAt: null })
  })

  it('404s a trip the ledger does not have, and one whose trip_start is not stored', async () => {
    ddbMock
      .on(GetCommand)
      .resolvesOnce({})
      .resolvesOnce({ Item: { pk: `TRIP#${TRIP}`, sk: 'STATE', tripId: TRIP, lastEventId: 'e-1', count_Geo: 12 } })
    const handler = createTripsHandler(makeDeps())
    const unknown = await handler(getEvent(OWNER))
    expect(unknown.statusCode).toBe(404)
    expect(parseBody(unknown)).toEqual({ error: `no trip ${TRIP}` })
    const early = await handler(getEvent(OWNER))
    expect(early.statusCode).toBe(404)
    expect(parseBody(early)).toEqual({ error: `no trip ${TRIP}` })
  })

  it('410s a deleted trip', async () => {
    ddbMock.on(GetCommand).resolves({ Item: fullRow(TRIP, { visibility: 'hidden', deletedAt: ENDED }) })
    const result = await createTripsHandler(makeDeps())(getEvent(OWNER))
    expect(result.statusCode).toBe(410)
    expect(parseBody(result)).toEqual({ error: 'this trip was deleted' })
  })
})

describe('GET /v1/events/{eventId}', () => {
  const EVENT = '7a1f4b3c-0d2e-4f56-8a9b-1c2d3e4f5a6b'
  const ARCHIVE_KEY = `events/2026/07/02/${EVENT}/event.json`
  /** Longer than the 200-character excerpt the homepage atlas keeps. */
  const LONG = 'Oakland ferry dock, no trip running, and the bay keeps its own schedule. '.repeat(6)

  const readEvent = (token?: string, eventId: string | undefined = EVENT) =>
    apiEvent({
      method: 'GET',
      path: `/v1/events/${eventId}`,
      routeKey: 'GET /v1/events/{eventId}',
      pathParameters: eventId === undefined ? undefined : { eventId },
      headers: token ? { authorization: `Bearer ${token}` } : {},
    })

  /** The receipt row the produce Lambda writes, after the archiver stamped it. */
  const receipt = (over: Record<string, unknown> = {}) => ({
    pk: `EV#${EVENT}`,
    sk: 'META',
    eventId: EVENT,
    status: 'produced',
    type: 'note',
    tripId: null,
    createdAt: '2026-07-02T15:06:00.000Z',
    receivedAt: '2026-07-02T15:06:02.000Z',
    seq: '01J1Z0000000000000000000',
    archivedAt: '2026-07-02T15:06:09.000Z',
    s3EventKey: ARCHIVE_KEY,
    gsi1pk: 'TRIP#UNTRIPPED',
    gsi1sk: '01J1Z0000000000000000000',
    ...over,
  })

  /** The archived envelope, device metadata included, as the archiver wrote it. */
  const archived = (over: Record<string, unknown> = {}) =>
    ({
      transformToString: async () =>
        JSON.stringify({
          schema: 'wos.event.v1',
          eventId: EVENT,
          type: 'note',
          createdAt: '2026-07-02T15:06:00.000Z',
          tzOffsetMin: -420,
          tripId: null,
          text: LONG,
          meta: { lat: 37.795, lon: -122.393, deviceModel: 'iPhone', batteryLevel: 0.42 },
          ...over,
        }),
    }) as never

  /** Serve the ledger rows the route reads; anything else is absent. */
  const ledgerHas = (rows: {
    receipt?: Record<string, unknown>
    state?: Record<string, unknown>
    revision?: Record<string, unknown>
    revisionPk?: string
  }) => {
    ddbMock.on(GetCommand).resolves({})
    if (rows.receipt) {
      ddbMock.on(GetCommand, { Key: { pk: `EV#${EVENT}`, sk: 'META' } }).resolves({ Item: rows.receipt })
    }
    if (rows.state) {
      ddbMock.on(GetCommand, { Key: { pk: `TRIP#${TRIP}`, sk: 'STATE' } }).resolves({ Item: rows.state })
    }
    if (rows.revision) {
      const pk = rows.revisionPk ?? 'REV#UNTRIPPED'
      ddbMock.on(GetCommand, { Key: { pk, sk: EVENT } }).resolves({ Item: { pk, sk: EVENT, ...rows.revision } })
    }
  }

  const archiveHas = (body = archived()) =>
    s3Mock.on(GetObjectCommand, { Bucket: 'wos-archive', Key: ARCHIVE_KEY }).resolves({ Body: body })

  const keysRead = () =>
    ddbMock.commandCalls(GetCommand).map((call) => call.args[0].input.Key as { pk: string; sk: string })

  it('401s without a token and 403s a friend token, without reading the ledger', async () => {
    const handler = createTripsHandler(makeDeps())
    expect((await handler(readEvent())).statusCode).toBe(401)
    const friend = await handler(readEvent(FRIEND))
    expect(friend.statusCode).toBe(403)
    expect(parseBody(friend)).toEqual({ error: 'events are owner-only' })
    expect(ddbMock.calls()).toHaveLength(0)
    expect(s3Mock.calls()).toHaveLength(0)
  })

  it('gives a stray its whole archived text, its time and its place, with only the listed fields', async () => {
    ledgerHas({ receipt: receipt() })
    archiveHas()
    const result = await createTripsHandler(makeDeps())(readEvent(OWNER))
    expect(result.statusCode).toBe(200)
    expect(parseBody(result)).toEqual({
      eventId: EVENT,
      tripId: null,
      type: 'note',
      text: LONG,
      createdAt: '2026-07-02T15:06:00.000Z',
      place: { lat: 37.795, lon: -122.393 },
      edited: false,
      deleted: false,
    })
    // the receipt and the revision, both strongly consistent; a stray has no trip row
    expect(keysRead()).toEqual([
      { pk: `EV#${EVENT}`, sk: 'META' },
      { pk: 'REV#UNTRIPPED', sk: EVENT },
    ])
    for (const call of ddbMock.commandCalls(GetCommand)) {
      expect(call.args[0].input).toMatchObject({ TableName: 'wos-ledger', ConsistentRead: true })
    }
    expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(1)
  })

  const EDITED_AT = '2026-07-03T08:00:00.000Z'
  const editedText = (text: string) => ({ text, editedAt: EDITED_AT, editSeq: '01J2' })
  const editedTime = (newCreatedAt: string) => ({ newCreatedAt, timeEditedAt: EDITED_AT, timeEditSeq: '01J2' })
  const editedPlace = (place: { lat: number; lon: number } | null) =>
    ({ place, placeEditedAt: EDITED_AT, placeEditSeq: '01J2' })

  it('gives the text of the newest edit, with the time and place of the capture', async () => {
    ledgerHas({
      receipt: receipt({ tripId: TRIP, gsi1pk: `TRIP#${TRIP}` }),
      state: stateItem(),
      revision: editedText('Ferry dock, rewritten.'),
      revisionPk: `REV#${TRIP}`,
    })
    archiveHas(archived({ tripId: TRIP }))
    const result = await createTripsHandler(makeDeps())(readEvent(OWNER))
    expect(result.statusCode).toBe(200)
    expect(parseBody(result)).toEqual({
      eventId: EVENT,
      tripId: TRIP,
      type: 'note',
      text: 'Ferry dock, rewritten.',
      createdAt: '2026-07-02T15:06:00.000Z',
      place: { lat: 37.795, lon: -122.393 },
      edited: true,
      deleted: false,
    })
    expect(keysRead()).toContainEqual({ pk: `REV#${TRIP}`, sk: EVENT })
  })

  it('gives the empty text of an edit that cleared it', async () => {
    ledgerHas({ receipt: receipt(), revision: editedText('') })
    archiveHas()
    const result = await createTripsHandler(makeDeps())(readEvent(OWNER))
    expect(parseBody(result)).toMatchObject({ text: '', edited: true, deleted: false })
  })

  it('gives the time and place of the newest edits, with the archived text', async () => {
    ledgerHas({
      receipt: receipt(),
      revision: { ...editedTime('2026-07-02T14:30:00.000Z'), ...editedPlace({ lat: 37.808, lon: -122.41 }) },
    })
    archiveHas()
    const result = await createTripsHandler(makeDeps())(readEvent(OWNER))
    expect(parseBody(result)).toMatchObject({
      text: LONG,
      createdAt: '2026-07-02T14:30:00.000Z',
      place: { lat: 37.808, lon: -122.41 },
      edited: false,
    })
  })

  it('gives a null place once an edit removed it', async () => {
    ledgerHas({ receipt: receipt(), revision: editedPlace(null) })
    archiveHas()
    const result = await createTripsHandler(makeDeps())(readEvent(OWNER))
    expect(parseBody(result)).toMatchObject({ text: LONG, place: null })
  })

  it('gives a null place for an event captured without coordinates', async () => {
    ledgerHas({ receipt: receipt() })
    archiveHas(archived({ meta: { deviceModel: 'iPhone' } }))
    const result = await createTripsHandler(makeDeps())(readEvent(OWNER))
    expect(parseBody(result)).toMatchObject({ text: LONG, place: null })
  })

  it('reads the coordinates under the names of the v0.1.0 app, which the app still sends', async () => {
    ledgerHas({ receipt: receipt() })
    archiveHas(archived({ meta: { latitude: 37.795, longitude: -122.393, horizontalAccuracy: 5, altitude: 12 } }))
    const result = await createTripsHandler(makeDeps())(readEvent(OWNER))
    // neither the altitude nor the accuracy leaves the archive
    expect(parseBody(result).place).toEqual({ lat: 37.795, lon: -122.393 })
  })

  it('gives the captured time in UTC, whatever offset the client sent', async () => {
    ledgerHas({ receipt: receipt({ createdAt: '2026-07-02T08:06:00.120-07:00' }) })
    archiveHas()
    const result = await createTripsHandler(makeDeps())(readEvent(OWNER))
    expect(parseBody(result)).toMatchObject({ createdAt: '2026-07-02T15:06:00.120Z' })
  })

  it('needs no archive for an event whose text and place both come from edits', async () => {
    const answers: unknown[] = []
    for (const place of [{ lat: 37.808, lon: -122.41 }, null]) {
      ledgerHas({
        receipt: receipt({ archivedAt: undefined, s3EventKey: undefined }),
        revision: { ...editedText('Ferry dock, rewritten.'), ...editedPlace(place) },
      })
      const result = await createTripsHandler(makeDeps())(readEvent(OWNER))
      expect(result.statusCode).toBe(200)
      answers.push(parseBody(result))
    }
    expect(answers).toMatchObject([
      { text: 'Ferry dock, rewritten.', place: { lat: 37.808, lon: -122.41 } },
      { text: 'Ferry dock, rewritten.', place: null },
    ])
    expect(s3Mock.calls()).toHaveLength(0)
  })

  it('gives an edited text without the place while the archiver has not stored the event', async () => {
    ledgerHas({
      receipt: receipt({ archivedAt: undefined, s3EventKey: undefined }),
      revision: { ...editedText('Ferry dock, rewritten.'), ...editedTime('2026-07-02T14:30:00.000Z') },
    })
    const result = await createTripsHandler(makeDeps())(readEvent(OWNER))
    expect(result.statusCode).toBe(200)
    expect(parseBody(result)).toEqual({
      eventId: EVENT,
      tripId: null,
      type: 'note',
      text: 'Ferry dock, rewritten.',
      createdAt: '2026-07-02T14:30:00.000Z',
      edited: true,
      deleted: false,
    })
    expect(s3Mock.calls()).toHaveLength(0)
  })

  it('gives an edited text without the place when the archived envelope cannot be read', async () => {
    ledgerHas({ receipt: receipt(), revision: editedText('Ferry dock, rewritten.') })
    const result = await createTripsHandler(makeDeps())(readEvent(OWNER))
    expect(result.statusCode).toBe(200)
    const answer = parseBody(result)
    expect(answer).toMatchObject({ text: 'Ferry dock, rewritten.', createdAt: '2026-07-02T15:06:00.000Z' })
    expect(answer).not.toHaveProperty('place')
  })

  it.each([
    ['a blank rename of a trip', 'trip_start', editedText('  ')],
    ['a text edit of a type that keeps its text', 'trip_end', editedText('rewritten')],
    ['a new time for a type that keeps its time', 'trip_end', editedTime('2026-07-02T14:30:00.000Z')],
    ['a new place for a type that keeps its place', 'trip_end', editedPlace({ lat: 37.808, lon: -122.41 })],
    ['a removed place of a position', 'location', editedPlace(null)],
    ['a delete of a type that cannot be deleted', 'trip_start', { deletedAt: EDITED_AT }],
  ])('gives the captured event past %s', async (_case, type, revision) => {
    ledgerHas({
      receipt: receipt({ type, tripId: TRIP, gsi1pk: `TRIP#${TRIP}` }),
      state: stateItem(),
      revision,
      revisionPk: `REV#${TRIP}`,
    })
    archiveHas(archived({ type, tripId: TRIP, text: 'SF · Jul 2026' }))
    const result = await createTripsHandler(makeDeps())(readEvent(OWNER))
    expect(result.statusCode).toBe(200)
    expect(parseBody(result)).toEqual({
      eventId: EVENT,
      tripId: TRIP,
      type,
      text: 'SF · Jul 2026',
      createdAt: '2026-07-02T15:06:00.000Z',
      place: { lat: 37.795, lon: -122.393 },
      edited: false,
      deleted: false,
    })
  })

  it('answers deleted with no text and no place for a deleted event, archived or not', async () => {
    ledgerHas({
      receipt: receipt({ archivedAt: undefined, s3EventKey: undefined }),
      revision: {
        deletedAt: EDITED_AT,
        ...editedText('edited first'),
        ...editedTime('2026-07-02T14:30:00.000Z'),
        ...editedPlace({ lat: 37.808, lon: -122.41 }),
      },
    })
    const result = await createTripsHandler(makeDeps())(readEvent(OWNER))
    expect(result.statusCode).toBe(200)
    expect(parseBody(result)).toEqual({
      eventId: EVENT,
      tripId: null,
      type: 'note',
      text: null,
      createdAt: '2026-07-02T14:30:00.000Z',
      place: null,
      edited: false,
      deleted: true,
    })
    expect(s3Mock.calls()).toHaveLength(0)
  })

  it('gives null for an archived event without text', async () => {
    ledgerHas({ receipt: receipt({ type: 'photo' }) })
    archiveHas(archived({ type: 'photo', text: null }))
    const result = await createTripsHandler(makeDeps())(readEvent(OWNER))
    expect(parseBody(result)).toMatchObject({ type: 'photo', text: null, edited: false, deleted: false })
  })

  it('reads an id in capitals as its lowercase form, the one in the ledger', async () => {
    ledgerHas({ receipt: receipt() })
    archiveHas()
    const result = await createTripsHandler(makeDeps())(readEvent(OWNER, EVENT.toUpperCase()))
    expect(result.statusCode).toBe(200)
    expect(parseBody(result)).toMatchObject({ eventId: EVENT })
    expect(keysRead()).toEqual([
      { pk: `EV#${EVENT}`, sk: 'META' },
      { pk: 'REV#UNTRIPPED', sk: EVENT },
    ])
  })

  it('404s an event the ledger has no receipt for, without reading the archive', async () => {
    ledgerHas({})
    const result = await createTripsHandler(makeDeps())(readEvent(OWNER))
    expect(result.statusCode).toBe(404)
    expect(parseBody(result)).toEqual({ error: `no event ${EVENT}` })
    expect(s3Mock.calls()).toHaveLength(0)
  })

  it.each([
    ['unedited', undefined],
    ['with a new time and place', { ...editedTime('2026-07-02T14:30:00.000Z'), ...editedPlace({ lat: 37.808, lon: -122.41 }) }],
  ])('409s an event the archiver has not stored yet, %s', async (_case, revision) => {
    ledgerHas({ receipt: receipt({ status: 'received', archivedAt: undefined, s3EventKey: undefined }), revision })
    const result = await createTripsHandler(makeDeps())(readEvent(OWNER))
    expect(result.statusCode).toBe(409)
    expect(result.body).toBe('{"error":"not archived yet"}')
    expect(s3Mock.calls()).toHaveLength(0)
  })

  it('410s an event of a deleted trip, without reading its revision or the archive', async () => {
    ledgerHas({
      receipt: receipt({ tripId: TRIP, gsi1pk: `TRIP#${TRIP}` }),
      state: stateItem({ visibility: 'hidden', deletedAt: '2026-07-04T00:00:00.000Z' }),
      revision: { text: 'never shown' },
      revisionPk: `REV#${TRIP}`,
    })
    const result = await createTripsHandler(makeDeps())(readEvent(OWNER))
    expect(result.statusCode).toBe(410)
    expect(parseBody(result)).toEqual({ error: 'this trip was deleted' })
    expect(keysRead()).not.toContainEqual({ pk: `REV#${TRIP}`, sk: EVENT })
    expect(s3Mock.calls()).toHaveLength(0)
  })

  describe('a row that a replay wrote after the ledger was lost', () => {
    /** `just replay --reset` leaves the key alone, and the archiver stamps it. */
    const bare = { pk: `EV#${EVENT}`, sk: 'META', archivedAt: '2026-12-01T00:00:00.000Z', s3EventKey: ARCHIVE_KEY }

    it('gives the type, the trip and the time of the archived envelope, and the edits', async () => {
      ledgerHas({
        receipt: bare,
        state: stateItem(),
        revision: editedText('Ferry dock, rewritten.'),
        revisionPk: `REV#${TRIP}`,
      })
      archiveHas(archived({ tripId: TRIP, createdAt: '2026-07-02T08:06:00.120-07:00' }))
      const result = await createTripsHandler(makeDeps())(readEvent(OWNER))
      expect(result.statusCode).toBe(200)
      expect(parseBody(result)).toEqual({
        eventId: EVENT,
        tripId: TRIP,
        type: 'note',
        text: 'Ferry dock, rewritten.',
        createdAt: '2026-07-02T15:06:00.120Z',
        place: { lat: 37.795, lon: -122.393 },
        edited: true,
        deleted: false,
      })
    })

    it('410s an event of a deleted trip', async () => {
      ledgerHas({ receipt: bare, state: stateItem({ visibility: 'hidden', deletedAt: '2026-07-04T00:00:00.000Z' }) })
      archiveHas(archived({ tripId: TRIP }))
      const result = await createTripsHandler(makeDeps())(readEvent(OWNER))
      expect(result.statusCode).toBe(410)
    })
  })

  it('answers 500 when the archived envelope cannot be read', async () => {
    ledgerHas({ receipt: receipt() })
    const result = await createTripsHandler(makeDeps())(readEvent(OWNER))
    expect(result.statusCode).toBe(500)
    expect(parseBody(result)).toEqual({ error: 'internal error' })
  })
})

describe('routing', () => {
  const ownerEvent = (routeKey: string, pathParameters?: Record<string, string>) =>
    apiEvent({
      method: routeKey.split(' ')[0],
      path: '/v1/trips',
      routeKey,
      pathParameters,
      headers: { authorization: `Bearer ${OWNER}` },
    })

  it.each(['PUT /v1/trips/{tripId}', 'POST /v1/trips', 'DELETE /v1/trips/{tripId}/publish'])(
    'answers 405 to %s, a trips path with another method',
    async (routeKey) => {
      const result = await createTripsHandler(makeDeps())(ownerEvent(routeKey, { tripId: TRIP }))
      expect(result.statusCode).toBe(405)
      expect(ddbMock.calls()).toHaveLength(0)
    },
  )

  it.each(['$default', 'GET /v1/health'])('answers 404 to the route %s', async (routeKey) => {
    const result = await createTripsHandler(makeDeps())(ownerEvent(routeKey, { tripId: TRIP }))
    expect(result.statusCode).toBe(404)
    expect(ddbMock.calls()).toHaveLength(0)
  })

  it('checks the token before the route', async () => {
    const result = await createTripsHandler(makeDeps())(
      apiEvent({ method: 'PUT', path: '/v1/trips', routeKey: 'PUT /v1/trips' }),
    )
    expect(result.statusCode).toBe(401)
  })

  it('a missing path parameter is a 404, not a crash', async () => {
    const handler = createTripsHandler(makeDeps())
    for (const routeKey of [
      'POST /v1/trips/{tripId}/publish',
      'GET /v1/trips/{tripId}',
      'DELETE /v1/trips/{tripId}',
      'GET /v1/events/{eventId}',
    ]) {
      const result = await handler(ownerEvent(routeKey))
      expect(result.statusCode).toBe(404)
    }
    expect(ddbMock.calls()).toHaveLength(0)
  })
})
