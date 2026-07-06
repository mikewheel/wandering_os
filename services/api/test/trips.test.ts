import { beforeEach, describe, expect, it } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DeleteObjectsCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3'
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

beforeEach(() => {
  ddbMock.reset()
  s3Mock.reset()
  lambdaMock.reset()
  cloudFrontMock.reset()
  ddbMock.on(GetCommand).resolves({ Item: stateItem() })
  ddbMock.on(UpdateCommand).resolves({})
  s3Mock.on(ListObjectsV2Command).resolves({ Contents: [{ Key: `trips/${TRIP}/data.json` }] })
  s3Mock.on(DeleteObjectsCommand).resolves({})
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

  it('is idempotent: an already-hidden trip is 202 with no second sweep or invalidation', async () => {
    ddbMock.on(GetCommand).resolves({ Item: stateItem({ visibility: 'hidden' }) })
    const handler = createTripsHandler(makeDeps())
    const result = await handler(deleteEvent(OWNER))
    expect(result.statusCode).toBe(202)
    expect(parseBody(result)).toMatchObject({ tripId: TRIP, status: 'hidden' })
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0)
    expect(s3Mock.commandCalls(DeleteObjectsCommand)).toHaveLength(0)
    expect(cloudFrontMock.commandCalls(CreateInvalidationCommand)).toHaveLength(0)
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
