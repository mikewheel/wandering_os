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
  createDdbRevisionStore,
  createLogger,
  geoOf,
  isHeld,
  readTripStates,
  reviseEnvelope,
  verifyToken,
  withheldReason,
  type CanonicalType,
  type Envelope,
  type EventRevision,
  type Place,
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
 * The two public files that list trips: the listing in the footer of the trip
 * pages, and the homepage's atlas (PRD §9.7), which holds every visible trip
 * plus every stray. Both live OUTSIDE the swept trips/<id>/ prefix, so the
 * takedown edits them itself; a hidden trip's name, dates and route would stay
 * public otherwise. publishTrip's hidden guard also removes a trip, but it
 * runs only on a publish, which a hidden archived trip never gets. Key, cache
 * class and write contract (`removeFromList`) are those of the publisher's
 * tripsIndex.ts and atlas.ts.
 */
const TRIPS_INDEX_KEY = 'trips/index.json'
const ATLAS_KEY = 'atlas/data.json'
const LIST_CACHE = 'public, max-age=30'
const LIST_WRITE_ATTEMPTS = 3

/** The routes API Gateway sends to this function, as `event.routeKey` names them. */
const LIST_ROUTE = 'GET /v1/trips'
const GET_ROUTE = 'GET /v1/trips/{tripId}'
const PUBLISH_ROUTE = 'POST /v1/trips/{tripId}/publish'
const UNPUBLISH_ROUTE = 'DELETE /v1/trips/{tripId}'
const EVENT_ROUTE = 'GET /v1/events/{eventId}'
const TRIP_PATHS = new Set(['/v1/trips', '/v1/trips/{tripId}', '/v1/trips/{tripId}/publish'])

const textOf = (value: unknown): string | null => (typeof value === 'string' ? value : null)

/**
 * One event as `GET /v1/events/{eventId}` gives it to the owner: what the
 * website's editor starts from, and what the app shows of an event that was
 * changed on the website. The coordinates are all that leaves the archived
 * envelope's metadata.
 */
export interface OwnerEvent {
  eventId: string
  tripId: string | null
  type: CanonicalType
  /** The newest edit's text, else the archived envelope's; null for a deleted event. */
  text: string | null
  /** The newest edit's time, else the captured one, in UTC. */
  createdAt: string
  /**
   * The newest edit's place, else the archived envelope's; null for an event
   * without one and for a deleted event. Left out when no edit set it and the
   * archived envelope cannot be read.
   */
  place?: Place | null
  /** True when `text` comes from an edit. */
  edited: boolean
  deleted: boolean
}

const placeOf = (env: Envelope): Place | null => {
  const geo = geoOf(env)
  return geo && { lat: geo.lat, lon: geo.lon }
}

/** An event as the ledger alone knows it. */
interface LedgerEvent {
  deleted: boolean
  createdAt: string
  /** Undefined when no edit set it, and `place` likewise. */
  text?: string
  place?: Place | null
}

/**
 * The event's receipt with its merged revision applied. `reviseEnvelope`
 * decides which revisions count for the event's type.
 */
function ledgerEventOf(
  eventId: string,
  receipt: Record<string, unknown>,
  revision: EventRevision | undefined,
): LedgerEvent {
  const captured: Envelope = {
    schema: 1,
    eventId,
    type: receipt.type as CanonicalType,
    createdAt: new Date(String(receipt.createdAt)).toISOString(),
    tzOffsetMin: null,
    tripId: textOf(receipt.tripId),
    streamSessionId: null,
    text: null,
    meta: {},
  }
  const edited = reviseEnvelope(captured, revision && { ...revision, deleted: false }) ?? captured
  return {
    deleted: reviseEnvelope(captured, revision) === null,
    createdAt: edited.createdAt,
    text: edited.text ?? undefined,
    // an edit that sets or removes the place gives the envelope a new `meta`
    place: edited.meta === captured.meta ? undefined : placeOf(edited),
  }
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
 * - `GET /v1/events/{eventId}` — one event's current text, time and place as an
 *   `OwnerEvent`: each from the newest edit of it, in the ledger's revision
 *   row, else as captured. The homepage atlas keeps an excerpt of a stray's
 *   text, so the website's editor starts from this answer, and the app shows
 *   it in place of an older copy. 404 for an event without a receipt row, 409
 *   before the archiver has stored it, unless its text was edited already, 410
 *   when its trip was deleted.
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
   * Drop the trip's entry from one of the public lists. Returns whether it was
   * listed. The other entries pass through as they are, and `bodyOf` puts the
   * new file together from them and the file that was read. An absent or
   * unreadable file lists nothing, and the next publish of a visible trip
   * writes it anew.
   *
   * The publishers write both files too, so the write carries the ETag of the
   * read as If-Match, and a write that loses to another one reads the file
   * again. After LIST_WRITE_ATTEMPTS losses this throws: the DELETE answers
   * 500 without its completion stamp, and a retry runs the takedown again.
   */
  const removeFromList = async (
    key: string,
    tripId: string,
    bodyOf: (kept: unknown[], stored: { strays?: unknown }) => unknown,
  ): Promise<boolean> => {
    for (let attempt = 1; attempt <= LIST_WRITE_ATTEMPTS; attempt += 1) {
      let stored: { trips?: unknown; strays?: unknown } | null
      let etag: string | undefined
      try {
        const result = await deps.s3.send(
          new GetObjectCommand({ Bucket: deps.env.webBucket, Key: key }),
        )
        etag = result.ETag
        const text = (await result.Body?.transformToString()) ?? ''
        try {
          stored = JSON.parse(text) as typeof stored
        } catch {
          return false // corrupt: nothing trustworthy to remove
        }
      } catch (err) {
        if ((err as Error).name === 'NoSuchKey') return false // absent = not listed
        throw err
      }
      if (!Array.isArray(stored?.trips)) return false
      const kept = stored.trips.filter((entry) => (entry as { id?: unknown } | null)?.id !== tripId)
      if (kept.length === stored.trips.length) return false
      try {
        await deps.s3.send(
          new PutObjectCommand({
            Bucket: deps.env.webBucket,
            Key: key,
            // the exact pretty-printed + trailing-newline shape the publisher writes
            Body: JSON.stringify(bodyOf(kept, stored), null, 2) + '\n',
            ContentType: 'application/json',
            CacheControl: LIST_CACHE,
            IfMatch: etag,
          }),
        )
        return true
      } catch (err) {
        const name = (err as Error).name
        // 412 (precondition lost) / 409 (rival conditional write in flight):
        // someone else wrote the file — re-read and retry.
        if (name === 'PreconditionFailed' || name === 'ConditionalRequestConflict') continue
        throw err
      }
    }
    throw new Error(`${key} conditional write failed after ${LIST_WRITE_ATTEMPTS} attempts`)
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

    // Neither public list is under the swept prefix. Both ride the 30 s cache
    // class, so they need no CloudFront invalidation.
    const indexUpdated = await removeFromList(TRIPS_INDEX_KEY, tripId, (kept) => ({ trips: kept }))
    const atlasUpdated = await removeFromList(ATLAS_KEY, tripId, (kept, { strays }) => ({
      schema: 'atlas.v1',
      generatedAt: now().toISOString(),
      trips: kept,
      strays: Array.isArray(strays) ? strays : [],
    }))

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

  /** The event as the archiver stored it, or null before it has. */
  const readArchived = async (row: Record<string, unknown>): Promise<Envelope | null> => {
    const key = textOf(row.s3EventKey)
    if (key === null) return null
    const stored = await deps.s3.send(
      new GetObjectCommand({ Bucket: deps.env.archiveBucket, Key: key }),
    )
    return JSON.parse((await stored.Body?.transformToString()) ?? '') as Envelope
  }

  /**
   * The event's receipt row, its trip's STATE row and its merged revision,
   * all strongly consistent, so an edit saved a moment ago shows. The ledger
   * holds every id in lower case. The archived envelope gives the text and the
   * place that no edit set. An edited text goes out also while that envelope
   * is missing or unreadable, without the place.
   *
   * When the ledger was lost, `just replay --reset` writes a row without the
   * event. The archived envelope then stands in for the receipt.
   */
  const readEvent = async (askedId: string): Promise<ApiResult> => {
    const eventId = askedId.toLowerCase()
    const row = await getReceipt(eventId)
    if (!row) return error(404, `no event ${eventId}`)
    const receipt = row.type === undefined ? await readArchived(row) : row
    if (!receipt) return error(409, 'not archived yet')
    const type = receipt.type as CanonicalType
    const tripId = textOf(receipt.tripId)
    if (tripId !== null && withheldReason(await getState(tripId)) === 'deleted') {
      return error(410, 'this trip was deleted')
    }

    const revision = await revisions.get(tripId, eventId)
    const { deleted, createdAt, text: newText, place: newPlace } = ledgerEventOf(eventId, receipt, revision)
    const answer = (text: string | null, place: Place | null | undefined): ApiResult => {
      const edited = !deleted && newText !== undefined
      return json(200, { eventId, tripId, type, text, createdAt, place, edited, deleted } satisfies OwnerEvent)
    }
    if (deleted) return answer(null, null)
    if (newText === undefined) {
      const archived = await readArchived(row)
      if (!archived) return error(409, 'not archived yet')
      return answer(textOf(archived.text), newPlace === undefined ? placeOf(archived) : newPlace)
    }
    if (newPlace !== undefined) return answer(newText, newPlace)
    const archived = await readArchived(row).catch((err: unknown) => {
      log.warn('archived envelope unreadable', { eventId, err })
      return null
    })
    return answer(newText, archived ? placeOf(archived) : undefined)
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
