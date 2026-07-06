import type { APIGatewayProxyEventV2 } from 'aws-lambda'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { DeleteObjectsCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3'
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda'
import { CloudFrontClient, CreateInvalidationCommand } from '@aws-sdk/client-cloudfront'
import { bearerFrom, createLogger, verifyToken, type TokenEntry } from '@wos/shared'
import { loadTokensFromSsm } from './auth.js'
import { error, json, type ApiResult } from './http.js'

const log = createLogger('trips')

/**
 * Per-trip publish cooldown: a jittery double-tap must not fan out redundant
 * multi-minute sharp runs. The final pass is an idempotent overwrite, so this
 * is cost control, not correctness (PUBLISH_TRIGGER_PLAN open decision #2 —
 * owner adopted the simple cooldown over a ledger lock).
 */
export const PUBLISH_COOLDOWN_SEC = 30

export interface TripsDeps {
  ddb: DynamoDBDocumentClient
  s3: S3Client
  lambda: LambdaClient
  cloudFront: CloudFrontClient
  loadTokens: () => Promise<TokenEntry[]>
  now?: () => Date
  env: {
    ledgerTable: string
    webBucket: string
    distributionId: string
    publisherFn: string
  }
}

/**
 * Owner-only trips surface (PUBLISH_TRIGGER_PLAN + UNPUBLISH_PLAN, both
 * implemented 2026-07-06), modeled on zones.ts:
 *
 * - `POST /v1/trips/{tripId}/publish` — clear the hidden flag (un-hide) and
 *   fire the final-pass publisher λ asynchronously (InvocationType Event; the
 *   sharp re-encode runs minutes and must not sit inside the 29 s API window).
 *   202-only feedback by design; the page refreshes on the next poll.
 * - `DELETE /v1/trips/{tripId}` — takedown: set `visibility: 'hidden'` on the
 *   ledger TRIP#<id>/STATE overlay (durable outside the event stream, so it
 *   survives `just replay` like privacy zones), empty `trips/<id>/*` from the
 *   blog bucket, and issue ONE CloudFront invalidation with the single
 *   wildcard path (free tier; per-object paths bill $0.005 each, §16.5).
 *
 * DELETE is a **web-visibility verb, not a trip-lifecycle verb** (owner
 * decision, 2026-07-06): hiding a live trip pulls the page but never emits
 * `trip_end` — capture continues to the archive and graph, and the hidden
 * URL hard-404s (no tombstone — a tombstone leaks that the trip existed).
 * Hidden trips stay archived and re-publishable forever; hard erase is a
 * separate break-glass CLI, deliberately not this endpoint.
 */
export function createTripsHandler(deps: TripsDeps) {
  const now = deps.now ?? (() => new Date())

  const getState = async (tripId: string): Promise<Record<string, unknown> | undefined> =>
    (
      await deps.ddb.send(
        new GetCommand({
          TableName: deps.env.ledgerTable,
          Key: { pk: `TRIP#${tripId}`, sk: 'STATE' },
        }),
      )
    ).Item

  const publish = async (tripId: string, state: Record<string, unknown>): Promise<ApiResult> => {
    const triggeredAt =
      typeof state.publishTriggeredAt === 'string' ? Date.parse(state.publishTriggeredAt) : NaN
    // The cooldown debounces redundant RENDERS only — never a hidden trip.
    // Publish is the un-hide verb: after publish → unpublish → re-publish
    // inside 30 s, the deferred-to in-flight publish sees `hidden` and
    // performs a takedown, so debouncing here would strand the trip hidden
    // while telling the owner it is publishing.
    if (
      state.visibility !== 'hidden' &&
      Number.isFinite(triggeredAt) &&
      now().getTime() - triggeredAt < PUBLISH_COOLDOWN_SEC * 1000
    ) {
      // Debounced: the publish already in flight will render the same bytes.
      log.info('publish debounced', { tripId })
      return json(202, { tripId, status: 'publishing', debounced: true })
    }

    // Un-hide + stamp the cooldown in one write. Publish is also the un-hide
    // verb (UNPUBLISH plan step 1): clearing the flag here is what brings a
    // taken-down page back.
    await deps.ddb.send(
      new UpdateCommand({
        TableName: deps.env.ledgerTable,
        Key: { pk: `TRIP#${tripId}`, sk: 'STATE' },
        UpdateExpression: 'SET visibility = :visible, publishTriggeredAt = :now',
        ExpressionAttributeValues: { ':visible': 'visible', ':now': now().toISOString() },
      }),
    )

    await deps.lambda.send(
      new InvokeCommand({
        FunctionName: deps.env.publisherFn,
        InvocationType: 'Event', // async: the API answers in ms, sharp runs minutes
        Payload: Buffer.from(JSON.stringify({ tripId })),
      }),
    )
    log.info('publish triggered', { tripId })
    return json(202, { tripId, status: 'publishing' })
  }

  const unpublish = async (tripId: string, state: Record<string, unknown>): Promise<ApiResult> => {
    if (state.visibility === 'hidden') {
      // Idempotent: repeat DELETEs must not storm CloudFront with
      // invalidations or re-sweep an already-empty prefix.
      log.info('already hidden', { tripId })
      return json(202, { tripId, status: 'hidden', alreadyHidden: true })
    }

    // Overlay first: even if the sweep below fails mid-way, both publishers
    // now refuse to regenerate the page (self-healing via the core guard).
    await deps.ddb.send(
      new UpdateCommand({
        TableName: deps.env.ledgerTable,
        Key: { pk: `TRIP#${tripId}`, sk: 'STATE' },
        UpdateExpression: 'SET visibility = :hidden, hiddenAt = :now',
        ExpressionAttributeValues: { ':hidden': 'hidden', ':now': now().toISOString() },
      }),
    )

    // Empty trips/<id>/ from the blog bucket — paginated list + batch delete
    // (DeleteObjects caps at 1,000 keys, one batch per listed page).
    const prefix = `trips/${tripId}/`
    let deleted = 0
    let token: string | undefined
    do {
      const page = await deps.s3.send(
        new ListObjectsV2Command({
          Bucket: deps.env.webBucket,
          Prefix: prefix,
          ContinuationToken: token,
        }),
      )
      const keys = (page.Contents ?? []).flatMap((object) =>
        object.Key !== undefined ? [{ Key: object.Key }] : [],
      )
      if (keys.length > 0) {
        await deps.s3.send(
          new DeleteObjectsCommand({
            Bucket: deps.env.webBucket,
            Delete: { Objects: keys, Quiet: true },
          }),
        )
        deleted += keys.length
      }
      token = page.NextContinuationToken
    } while (token)

    // ONE invalidation, ONE wildcard path — the free-tier shape (§16.5).
    await deps.cloudFront.send(
      new CreateInvalidationCommand({
        DistributionId: deps.env.distributionId,
        InvalidationBatch: {
          CallerReference: `unpublish-${tripId}-${now().getTime()}`,
          Paths: { Quantity: 1, Items: [`/${prefix}*`] },
        },
      }),
    )
    log.info('hidden', { tripId, deleted })
    return json(202, { tripId, status: 'hidden' })
  }

  return async (event: APIGatewayProxyEventV2): Promise<ApiResult> => {
    try {
      const token = verifyToken(bearerFrom(event.headers ?? {}), await deps.loadTokens())
      if (!token) return error(401, 'missing or invalid bearer token')
      if (token.role !== 'owner') return error(403, 'trip publishing is owner-only')

      const tripId = event.pathParameters?.tripId
      if (!tripId) return error(404, 'no tripId in path')

      const method = event.requestContext.http.method
      if (method !== 'POST' && method !== 'DELETE') {
        return error(405, 'POST …/publish to (re)publish, DELETE to unpublish')
      }

      // A typo must be a 404, not a silent no-op invoke (PUBLISH plan step 1).
      const state = await getState(tripId)
      if (!state) return error(404, `no trip ${tripId}`)

      return method === 'POST' ? publish(tripId, state) : unpublish(tripId, state)
    } catch (err) {
      log.error('trips failed', { err })
      return error(500, 'internal error')
    }
  }
}

let defaults: TripsDeps | undefined

const defaultDeps = (): TripsDeps => {
  defaults ??= {
    ddb: DynamoDBDocumentClient.from(new DynamoDBClient({})),
    s3: new S3Client({}),
    lambda: new LambdaClient({}),
    cloudFront: new CloudFrontClient({}),
    loadTokens: loadTokensFromSsm,
    env: {
      ledgerTable: process.env.WOS_LEDGER_TABLE ?? '',
      webBucket: process.env.WOS_WEB_BUCKET ?? '',
      distributionId: process.env.WOS_DISTRIBUTION_ID ?? '',
      publisherFn: process.env.WOS_PUBLISHER_FN ?? '',
    },
  }
  return defaults
}

export const handler = (event: APIGatewayProxyEventV2): Promise<ApiResult> =>
  createTripsHandler(defaultDeps())(event)
