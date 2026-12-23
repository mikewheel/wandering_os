import type { APIGatewayProxyEventV2 } from 'aws-lambda'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda'
import { CloudFrontClient, CreateInvalidationCommand } from '@aws-sdk/client-cloudfront'
import {
  bearerFrom,
  canDelete,
  canEditText,
  createDdbRevisionStore,
  createLogger,
  isHeld,
  readTripStates,
  verifyToken,
  withheldReason,
  type CanonicalType,
  type TokenEntry,
  type WithheldReason,
} from '@wos/shared'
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

/**
 * The friend-facing trip listing (same key + cache class the publisher's
 * tripsIndex module writes). It lives OUTSIDE the swept trips/<id>/ prefix,
 * so the takedown must edit it explicitly: the only other remover is
 * publishTrip's hidden guard, which needs a publish invoke a hidden archived
 * trip never gets.
 */
const TRIPS_INDEX_KEY = 'trips/index.json'
const TRIPS_INDEX_CACHE = 'public, max-age=30'

/**
 * The homepage atlas (PRD §9.7) — every visible trip plus every stray — also
 * lives OUTSIDE the swept trips/<id>/ prefix, so the takedown must edit it
 * explicitly, exactly like trips/index.json: without it the fully-public
 * homepage keeps showing a taken-down trip's name, route and bbox. Unlike the
 * index, the atlas has TWO independent writers (the publisher upserts the trip
 * half while the live-publisher rewrites the strays half), so the removal is a
 * CONDITIONAL write (S3 If-Match on the read's ETag, bounded retries) — the
 * same optimistic-concurrency contract publisher/src/atlas.ts#updateAtlas uses
 * — so it can never silently revert the strays writer's freshest half.
 */
const ATLAS_KEY = 'atlas/data.json'
const ATLAS_CACHE = 'public, max-age=30'
const ATLAS_WRITE_ATTEMPTS = 3

/** The routes API Gateway sends to this function, as `event.routeKey` names them. */
const LIST_ROUTE = 'GET /v1/trips'
const GET_ROUTE = 'GET /v1/trips/{tripId}'
const PUBLISH_ROUTE = 'POST /v1/trips/{tripId}/publish'
const UNPUBLISH_ROUTE = 'DELETE /v1/trips/{tripId}'
const EVENT_ROUTE = 'GET /v1/events/{eventId}'
const TRIP_PATHS = new Set(['/v1/trips', '/v1/trips/{tripId}', '/v1/trips/{tripId}/publish'])

/**
 * One event as `GET /v1/events/{eventId}` gives it to the owner: what the
 * website's editor starts from. No metadata leaves the archived envelope.
 */
export interface OwnerEvent {
  eventId: string
  tripId: string | null
  type: CanonicalType
  /** The newest edit's text, else the archived envelope's; null for a deleted event. */
  text: string | null
  /** True when `text` comes from an edit. */
  edited: boolean
  deleted: boolean
}

/**
 * One trip as `GET /v1/trips` and `GET /v1/trips/{tripId}` give it to the
 * owner. These fields are all that leaves the STATE row: no time zone, no
 * summary, no writer pointers or counts.
 */
export interface OwnerTrip {
  tripId: string
  name: string
  startedAt: string
  endedAt: string | null
  status: 'live' | 'archived'
  /** Why friends cannot see the trip (shared `withheldReason`), or null when they can. */
  withheld: Exclude<WithheldReason, 'deleted'> | null
  holdReleasedAt: string | null
}

const textOf = (value: unknown): string | null => (typeof value === 'string' ? value : null)

/**
 * The owner's view of a trip's STATE row, or null for a trip that was
 * deleted or whose `trip_start` is not stored yet (no `startedAt`).
 */
function ownerTripOf(tripId: string, state: Record<string, unknown>): OwnerTrip | null {
  const withheld = withheldReason(state)
  const startedAt = textOf(state.startedAt)
  if (withheld === 'deleted' || startedAt === null) return null
  return {
    tripId,
    name: textOf(state.name) ?? tripId,
    startedAt,
    endedAt: textOf(state.endedAt),
    status: state.status === 'live' ? 'live' : 'archived',
    withheld,
    holdReleasedAt: textOf(state.holdReleasedAt),
  }
}

/** The time a timestamp names; one that does not parse sorts last. */
const timeOf = (iso: string): number => {
  const time = Date.parse(iso)
  return Number.isNaN(time) ? -Infinity : time
}

/** Newest start first, by the time it names, whatever its offset; trips that started together by id. */
function newestFirst(a: OwnerTrip, b: OwnerTrip): number {
  const at = timeOf(a.startedAt)
  const bt = timeOf(b.startedAt)
  if (at !== bt) return at < bt ? 1 : -1
  return a.tripId < b.tripId ? -1 : a.tripId > b.tripId ? 1 : 0
}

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
    /** The event archive; the function reads `events/*` only. */
    archiveBucket: string
  }
}

/**
 * Owner-only trips surface (PUBLISH_TRIGGER_PLAN + UNPUBLISH_PLAN, both
 * implemented 2026-07-06), modeled on zones.ts. It routes on `event.routeKey`:
 *
 * - `GET /v1/trips` — every trip whose STATE row has `startedAt` and no
 *   `deletedAt`, newest start first, as `OwnerTrip`s. The ledger is read
 *   with a Scan (shared `readTripStates`), whose cost grows with the table;
 *   services/api/README.md has the numbers.
 * - `GET /v1/trips/{tripId}` — one `OwnerTrip`, from a consistent read, so a
 *   release made a moment ago shows. 404 for a trip without a STATE row or
 *   `startedAt`, 410 for a deleted one.
 * - `POST /v1/trips/{tripId}/publish` — clear the hidden flag (un-hide) and
 *   fire the final-pass publisher λ asynchronously (InvocationType Event; the
 *   sharp re-encode runs minutes and must not sit inside the 29 s API window).
 *   202-only feedback by design; the page refreshes on the next poll. A trip
 *   removed by `trip_delete` (a `deletedAt` tombstone) answers 410.
 * - `DELETE /v1/trips/{tripId}` — takedown: set `visibility: 'hidden'` on the
 *   ledger TRIP#<id>/STATE overlay (durable outside the event stream, so it
 *   survives `just replay` like privacy zones), empty `trips/<id>/*` from the
 *   blog bucket, drop the trip from the friend-facing trips/index.json, and
 *   issue ONE CloudFront invalidation with the single wildcard path (free
 *   tier; per-object paths bill $0.005 each, §16.5). Retries redo the whole
 *   sweep until `takedownCompletedAt` proves it finished once.
 * - `GET /v1/events/{eventId}` — one event's current text as an `OwnerEvent`:
 *   the newest edit's text from the ledger's revision row, else the text of
 *   the archived envelope. The homepage atlas keeps an excerpt of a stray's
 *   text, so the website's editor starts from this answer. 404 for an event
 *   without a receipt row, 409 before the archiver has stored it, 410 when
 *   its trip was deleted.
 *
 * DELETE is a **web-visibility verb, not a trip-lifecycle verb** (owner
 * decision, 2026-07-06): hiding a live trip pulls the page but never emits
 * `trip_end` — capture continues to the archive and graph, and the hidden
 * trip's files answer 403 like missing ones (no tombstone page — such a page
 * leaks that the trip existed).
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
          ConsistentRead: true, // a hold stored by the trip_start a moment ago is released too
        }),
      )
    ).Item

  const publish = async (tripId: string, state: Record<string, unknown>): Promise<ApiResult> => {
    // A trip_delete is final: nothing brings the page back.
    if (state.deletedAt !== undefined) return error(410, 'this trip was deleted')
    const triggeredAt =
      typeof state.publishTriggeredAt === 'string' ? Date.parse(state.publishTriggeredAt) : NaN
    // The cooldown debounces redundant RENDERS only — never a hidden or held
    // trip. Publish is the un-hide verb: after publish → unpublish →
    // re-publish inside 30 s, the deferred-to in-flight publish sees `hidden`
    // and performs a takedown, so debouncing here would strand the trip
    // hidden while telling the owner it is publishing.
    if (
      withheldReason(state) === null &&
      Number.isFinite(triggeredAt) &&
      now().getTime() - triggeredAt < PUBLISH_COOLDOWN_SEC * 1000
    ) {
      // Debounced: the publish already in flight will render the same bytes.
      log.info('publish debounced', { tripId })
      return json(202, { tripId, status: 'publishing', debounced: true })
    }

    // Un-hide + stamp the cooldown in one write. Publish is also the un-hide
    // verb (UNPUBLISH plan step 1): clearing the flag here is what brings a
    // taken-down page back. It also ends a hold (PRD §9.3), after which the
    // live-publisher keeps the page current like any other.
    const release = isHeld(state)
    try {
      await deps.ddb.send(
        new UpdateCommand({
          TableName: deps.env.ledgerTable,
          Key: { pk: `TRIP#${tripId}`, sk: 'STATE' },
          UpdateExpression:
            'SET visibility = :visible, publishTriggeredAt = :now' +
            (release ? ', holdReleasedAt = if_not_exists(holdReleasedAt, :now)' : ''),
          // a trip_delete that landed after the read above keeps the trip hidden
          ConditionExpression: 'attribute_not_exists(deletedAt)',
          ExpressionAttributeValues: { ':visible': 'visible', ':now': now().toISOString() },
        }),
      )
    } catch (err) {
      if ((err as Error).name === 'ConditionalCheckFailedException') {
        return error(410, 'this trip was deleted')
      }
      throw err
    }

    await deps.lambda.send(
      new InvokeCommand({
        FunctionName: deps.env.publisherFn,
        InvocationType: 'Event', // async: the API answers in ms, sharp runs minutes
        Payload: Buffer.from(JSON.stringify({ tripId })),
      }),
    )
    log.info('publish triggered', { tripId, ...(release ? { holdReleased: true } : {}) })
    return json(202, { tripId, status: 'publishing' })
  }

  /**
   * Drop the trip's entry from trips/index.json. Pass-through parse (same
   * salvage stance as the publisher's parseTripsIndex): unknown shapes and
   * other trips' entries are preserved byte-for-byte semantics-wise — we only
   * filter this trip out. A corrupt or absent listing means there is nothing
   * to remove; the next publish of any visible trip rebuilds it.
   */
  const removeFromTripsIndex = async (tripId: string): Promise<boolean> => {
    let raw: unknown = null
    try {
      const result = await deps.s3.send(
        new GetObjectCommand({ Bucket: deps.env.webBucket, Key: TRIPS_INDEX_KEY }),
      )
      try {
        raw = JSON.parse((await result.Body?.transformToString()) ?? '')
      } catch {
        raw = null // corrupt listing: nothing trustworthy to remove
      }
    } catch (err) {
      if ((err as Error).name !== 'NoSuchKey') throw err // absent = not listed
    }
    const trips = (raw as { trips?: unknown } | null)?.trips
    if (!Array.isArray(trips)) return false
    const kept = trips.filter(
      (entry) =>
        !(typeof entry === 'object' && entry !== null && (entry as { id?: unknown }).id === tripId),
    )
    if (kept.length === trips.length) return false
    await deps.s3.send(
      new PutObjectCommand({
        Bucket: deps.env.webBucket,
        Key: TRIPS_INDEX_KEY,
        // the exact pretty-printed + trailing-newline shape the publisher writes
        Body: JSON.stringify({ trips: kept }, null, 2) + '\n',
        ContentType: 'application/json',
        CacheControl: TRIPS_INDEX_CACHE,
      }),
    )
    return true
  }

  /**
   * Drop the trip's entry from atlas/data.json (§9.7) — the cross-feature bit
   * that keeps a taken-down trip off the fully-public homepage, not just off
   * the footer switcher. CONDITIONAL write (If-Match, bounded retries): read
   * the object with its ETag, filter this trip out of the `trips` half, put it
   * back only if the ETag still matches — a losing race re-reads and retries,
   * so the live-publisher's concurrent strays rewrite is never reverted. Only
   * the `trips` half changes; `strays` passes through untouched. Absent/corrupt
   * atlas = nothing to remove (the next publish or `just publish --atlas`
   * rebuilds it). Mirrors publisher/src/atlas.ts#updateAtlas +
   * upsertAtlasTrip(entry=null).
   */
  const removeFromAtlas = async (tripId: string): Promise<boolean> => {
    for (let attempt = 1; attempt <= ATLAS_WRITE_ATTEMPTS; attempt += 1) {
      let raw: unknown = null
      let etag: string | null = null
      try {
        const result = await deps.s3.send(
          new GetObjectCommand({ Bucket: deps.env.webBucket, Key: ATLAS_KEY }),
        )
        etag = result.ETag ?? null
        try {
          raw = JSON.parse((await result.Body?.transformToString()) ?? '')
        } catch {
          raw = null // corrupt atlas: nothing trustworthy to remove
        }
      } catch (err) {
        if ((err as Error).name === 'NoSuchKey') return false // absent = not listed
        throw err
      }
      const obj = raw as { trips?: unknown; strays?: unknown; generatedAt?: unknown } | null
      const trips = obj?.trips
      if (!Array.isArray(trips)) return false
      const kept = trips.filter(
        (entry) =>
          !(
            typeof entry === 'object' &&
            entry !== null &&
            (entry as { id?: unknown }).id === tripId
          ),
      )
      if (kept.length === trips.length) return false
      // Canonical atlas shape the publisher writes (schema/generatedAt/trips/
      // strays), so the file stays byte-consistent with updateAtlas' output.
      const strays = Array.isArray(obj?.strays) ? obj.strays : []
      const body = {
        schema: 'atlas.v1',
        generatedAt: now().toISOString(),
        trips: kept,
        strays,
      }
      try {
        await deps.s3.send(
          new PutObjectCommand({
            Bucket: deps.env.webBucket,
            Key: ATLAS_KEY,
            Body: JSON.stringify(body, null, 2) + '\n',
            ContentType: 'application/json',
            CacheControl: ATLAS_CACHE,
            ...(etag === null ? { IfNoneMatch: '*' } : { IfMatch: etag }),
          }),
        )
        return true
      } catch (err) {
        const name = (err as Error).name
        // 412 (precondition lost) / 409 (rival conditional write in flight):
        // someone else wrote the atlas — re-read and retry.
        if (name === 'PreconditionFailed' || name === 'ConditionalRequestConflict') continue
        throw err
      }
    }
    throw new Error(`atlas/data.json conditional write failed after ${ATLAS_WRITE_ATTEMPTS} attempts`)
  }

  const unpublish = async (tripId: string, state: Record<string, unknown>): Promise<ApiResult> => {
    // Two separate markers: `visibility` flips FIRST (even a half-failed
    // DELETE makes both publishers refuse to regenerate the page), while
    // `takedownCompletedAt` is stamped LAST, only after the sweep +
    // invalidation + index edit all succeeded. A DELETE that 500s mid-way
    // leaves the stamp absent, so the retry redoes the work instead of
    // short-circuiting on the flag — the flag alone proves nothing about the
    // bucket or the CDN cache.
    const alreadyHidden = state.visibility === 'hidden'
    const takedownComplete = alreadyHidden && typeof state.takedownCompletedAt === 'string'

    if (!alreadyHidden) {
      await deps.ddb.send(
        new UpdateCommand({
          TableName: deps.env.ledgerTable,
          Key: { pk: `TRIP#${tripId}`, sk: 'STATE' },
          UpdateExpression: 'SET visibility = :hidden, hiddenAt = :now',
          ExpressionAttributeValues: { ':hidden': 'hidden', ':now': now().toISOString() },
        }),
      )
    }

    // Empty trips/<id>/ from the blog bucket — paginated list + batch delete
    // (DeleteObjects caps at 1,000 keys, one batch per listed page). Runs on
    // EVERY DELETE: after a completed takedown the list finds nothing (one
    // cheap request), but it is also what re-sweeps residuals an in-flight
    // publish may have written back after the first takedown finished.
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
        const result = await deps.s3.send(
          new DeleteObjectsCommand({
            Bucket: deps.env.webBucket,
            Delete: { Objects: keys, Quiet: true },
          }),
        )
        // Quiet mode resolves even when keys fail — per-key failures arrive
        // ONLY in Errors. Throw so the DELETE 500s BEFORE the completion
        // stamp: counting them as deleted would mark the takedown complete
        // with objects still public, and no retry would ever re-attempt them.
        const failed = result.Errors ?? []
        if (failed.length > 0) {
          throw new Error(
            `DeleteObjects left ${failed.length} object(s) under ${prefix}: ` +
              failed.map((failure) => `${failure.Key} (${failure.Code})`).join(', '),
          )
        }
        deleted += keys.length
      }
      token = page.NextContinuationToken
    } while (token)

    // ONE invalidation, ONE wildcard path — the free-tier shape (§16.5).
    // Skipped only when a previous DELETE provably completed AND this sweep
    // found nothing new: that keeps repeat DELETEs from storming CloudFront
    // without ever leaving a half-failed takedown cached.
    // It runs before the listings: cached photos are the most sensitive part,
    // and a failure below must not leave them public.
    const unfinished = deleted > 0 || !takedownComplete
    if (unfinished) {
      await deps.cloudFront.send(
        new CreateInvalidationCommand({
          DistributionId: deps.env.distributionId,
          InvalidationBatch: {
            CallerReference: `unpublish-${tripId}-${now().getTime()}`,
            Paths: { Quantity: 1, Items: [`/${prefix}*`] },
          },
        }),
      )
    }

    // The friend-facing listing is NOT under the swept prefix — edit it here
    // or the hidden trip's name/dates stay publicly listed forever.
    const indexUpdated = await removeFromTripsIndex(tripId)
    // Same story for the homepage atlas (§9.7): outside the swept prefix, so a
    // taken-down trip would keep showing on the public homepage. Both ride the
    // 30 s cache class, so like the index this needs no CloudFront invalidation.
    const atlasUpdated = await removeFromAtlas(tripId)

    if (unfinished) {
      await deps.ddb.send(
        new UpdateCommand({
          TableName: deps.env.ledgerTable,
          Key: { pk: `TRIP#${tripId}`, sk: 'STATE' },
          UpdateExpression: 'SET takedownCompletedAt = :now',
          ExpressionAttributeValues: { ':now': now().toISOString() },
        }),
      )
    }

    log.info('hidden', { tripId, deleted, indexUpdated, atlasUpdated, alreadyHidden })
    return json(202, {
      tripId,
      status: 'hidden',
      ...(alreadyHidden ? { alreadyHidden: true } : {}),
    })
  }

  const listTrips = async (): Promise<OwnerTrip[]> =>
    (await readTripStates(deps.ddb, deps.env.ledgerTable))
      .flatMap((row) => ownerTripOf(row.tripId, row) ?? [])
      .sort(newestFirst)

  const revisions = createDdbRevisionStore(deps.ddb, deps.env.ledgerTable)

  const getReceipt = async (eventId: string): Promise<Record<string, unknown> | undefined> =>
    (
      await deps.ddb.send(
        new GetCommand({
          TableName: deps.env.ledgerTable,
          Key: { pk: `EV#${eventId}`, sk: 'META' },
          ConsistentRead: true,
        }),
      )
    ).Item

  /**
   * The event's receipt row, its trip's STATE row and its merged revision,
   * all strongly consistent, so an edit saved a moment ago shows. A receipt
   * keeps the id as its client sent it, so an id in capitals is read as given
   * and then in lowercase. A revision counts only where `reviseEnvelope`
   * would apply it: a delete of a type that can be deleted, and a text edit
   * of a type that takes text, other than a blank trip name. Otherwise the
   * text comes from the archived envelope.
   */
  const readEvent = async (askedId: string): Promise<ApiResult> => {
    let eventId = askedId
    let receipt = await getReceipt(eventId)
    if (!receipt && askedId !== askedId.toLowerCase()) {
      eventId = askedId.toLowerCase()
      receipt = await getReceipt(eventId)
    }
    if (!receipt) return error(404, `no event ${eventId}`)
    const type = receipt.type as CanonicalType
    const tripId = textOf(receipt.tripId)
    if (tripId !== null && withheldReason(await getState(tripId)) === 'deleted') {
      return error(410, 'this trip was deleted')
    }
    const answer = (text: string | null, edited: boolean, deleted: boolean): ApiResult =>
      json(200, { eventId, tripId, type, text, edited, deleted } satisfies OwnerEvent)

    const revision = await revisions.get(tripId, eventId)
    if (revision?.deleted && canDelete(type)) return answer(null, false, true)
    const edit = revision?.text
    if (edit !== undefined && canEditText(type) && !(type === 'trip_start' && edit.trim() === '')) {
      return answer(edit, true, false)
    }

    const key = textOf(receipt.s3EventKey)
    if (key === null) return error(409, 'not archived yet')
    const stored = await deps.s3.send(
      new GetObjectCommand({ Bucket: deps.env.archiveBucket, Key: key }),
    )
    const envelope = JSON.parse((await stored.Body?.transformToString()) ?? '') as { text?: unknown }
    return answer(textOf(envelope.text), false, false)
  }

  return async (event: APIGatewayProxyEventV2): Promise<ApiResult> => {
    try {
      const route = event.routeKey
      const token = verifyToken(bearerFrom(event.headers ?? {}), await deps.loadTokens())
      if (!token) return error(401, 'missing or invalid bearer token')
      if (token.role !== 'owner') {
        if (route === EVENT_ROUTE) return error(403, 'events are owner-only')
        return error(403, route.startsWith('GET ') ? 'trips are owner-only' : 'trip publishing is owner-only')
      }

      if (route === LIST_ROUTE) return json(200, { trips: await listTrips() })
      if (route === EVENT_ROUTE) {
        const eventId = event.pathParameters?.eventId
        return eventId ? await readEvent(eventId) : error(404, 'no eventId in path')
      }
      if (route !== GET_ROUTE && route !== PUBLISH_ROUTE && route !== UNPUBLISH_ROUTE) {
        return TRIP_PATHS.has(route.slice(route.indexOf(' ') + 1))
          ? error(405, 'GET to read, POST …/publish to (re)publish, DELETE to unpublish')
          : error(404, 'no such route')
      }

      const tripId = event.pathParameters?.tripId
      if (!tripId) return error(404, 'no tripId in path')

      // A typo must be a 404, not a silent no-op invoke (PUBLISH plan step 1).
      const state = await getState(tripId)
      if (!state) return error(404, `no trip ${tripId}`)

      if (route === GET_ROUTE) {
        if (withheldReason(state) === 'deleted') return error(410, 'this trip was deleted')
        const trip = ownerTripOf(tripId, state)
        return trip ? json(200, trip) : error(404, `no trip ${tripId}`)
      }

      // `return await`, not `return`: a bare returned promise rejects OUTSIDE
      // this try — the 500 path below would never run for sweep failures.
      return await (route === PUBLISH_ROUTE ? publish(tripId, state) : unpublish(tripId, state))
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
      archiveBucket: process.env.WOS_ARCHIVE_BUCKET ?? '',
    },
  }
  return defaults
}

export const handler = (event: APIGatewayProxyEventV2): Promise<ApiResult> =>
  createTripsHandler(defaultDeps())(event)
