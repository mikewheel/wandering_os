import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3'
import { GetCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import {
  tripStartStored,
  withheldReason,
  zoneListSchema,
  type PrivacyZone,
  type WithheldReason,
} from '@wos/shared'
import type { ArchiveReader } from './source.js'
import type { WebWriter } from './core.js'

/**
 * Server-side zone copy (PRD §4.6/§5.6): the same DDB item the zones λ
 * maintains. Server scrub layers must always read this copy — never a client
 * cache — so zones apply retroactively to fixes captured before they existed.
 */
export function createDdbZoneLoader(
  ddb: DynamoDBDocumentClient,
  table: string,
): () => Promise<PrivacyZone[]> {
  return async () => {
    const result = await ddb.send(
      new GetCommand({ TableName: table, Key: { pk: 'OWNER', sk: 'ZONES' } }),
    )
    return zoneListSchema.parse({ zones: result.Item?.zones ?? [] }).zones
  }
}

/**
 * The one visibility reader shared by the takedown guard (UNPUBLISH plan) and
 * the atlas exclusion (§9.7). It reads the trip's `TRIP#<id>/STATE` row and
 * applies the shared `withheldReason` rule: `deleted` for a trip removed by
 * `trip_delete` (shared/src/tripTombstones.ts), `hidden` for the owner's
 * takedown overlay the trips API writes, `held` for a trip that started with
 * "Publish while live" off and has not ended or been released (§9.3), `null`
 * when friends may see the trip. The read is consistent, so the batch that
 * carries `trip_start` sees the hold and the batch that carries `trip_end`
 * sees `endedAt`, both written before the event reached Kafka.
 *
 * Absent item, absent fields, or a missing table (some CLI/λ environments
 * have no ledger wired) all mean visible → `null`, so nothing existing
 * changes. Any OTHER read failure (IAM, throttle, network) throws — fail
 * CLOSED: the publish attempt fails and retries later via the ESM/CLI rather
 * than silently re-publishing (or re-exposing on the fully-public atlas) a
 * withheld trip.
 */
export function createDdbVisibilityLoader(
  ddb: DynamoDBDocumentClient,
  table: string,
): (tripId: string) => Promise<WithheldReason | null> {
  return async (tripId) => {
    try {
      const result = await ddb.send(
        new GetCommand({
          TableName: table,
          Key: { pk: `TRIP#${tripId}`, sk: 'STATE' },
          ConsistentRead: true,
        }),
      )
      return withheldReason(result.Item)
    } catch (error) {
      // table not wired yet = visible; everything else surfaces
      if ((error as Error).name === 'ResourceNotFoundException') return null
      throw error
    }
  }
}

/**
 * Whether a trip's `trip_start` is stored, by the shared `tripStartStored`
 * rule over its `TRIP#<id>/STATE` row. The produce function writes
 * `startedAt` before `trip_start` reaches Kafka, and a replay rebuilds it in
 * the graph-writer. A missing table counts as started, as in the visibility
 * loader; any other read failure throws.
 */
export function createDdbTripStartedLoader(
  ddb: DynamoDBDocumentClient,
  table: string,
): (tripId: string) => Promise<boolean> {
  return async (tripId) => {
    try {
      const { Item } = await ddb.send(
        new GetCommand({
          TableName: table,
          Key: { pk: `TRIP#${tripId}`, sk: 'STATE' },
          ConsistentRead: true,
          ProjectionExpression: 'startedAt',
        }),
      )
      return tripStartStored(Item)
    } catch (error) {
      if ((error as Error).name === 'ResourceNotFoundException') return true
      throw error
    }
  }
}

/** DeleteObjects takes at most this many keys. */
const DELETE_BATCH = 1000

/** data.json/live.json into the web bucket; Cache-Control rides the object. */
export function createS3WebWriter(s3: S3Client, bucket: string): WebWriter {
  const deleteBatch = async (keys: string[], describe: string): Promise<void> => {
    const result = await s3.send(
      new DeleteObjectsCommand({
        Bucket: bucket,
        Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true },
      }),
    )
    // Quiet mode resolves even when keys fail; per-key failures arrive only in
    // Errors. Throwing makes the caller retry, where counting them as deleted
    // would leave objects publicly fetchable.
    const failed = result.Errors ?? []
    if (failed.length > 0) {
      throw new Error(
        `DeleteObjects left ${failed.length} object(s) under ${describe}: ` +
          failed.map((failure) => `${failure.Key} (${failure.Code})`).join(', '),
      )
    }
  }
  const read = async (key: string): Promise<{ body: unknown; etag: string } | null> => {
    let raw: string
    let etag: string
    try {
      const result = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
      raw = await result.Body!.transformToString()
      etag = result.ETag ?? ''
    } catch (error) {
      // absent is a normal state (first publish ever) — real faults surface
      if ((error as Error).name === 'NoSuchKey') return null
      throw error
    }
    try {
      return { body: JSON.parse(raw) as unknown, etag }
    } catch {
      // a corrupt object must never block a publish — rebuild instead; the
      // etag survives so a conditional write can atomically replace it
      return { body: null, etag }
    }
  }
  const putParams = (key: string, body: unknown, cacheControl: string) => ({
    Bucket: bucket,
    Key: key,
    Body: JSON.stringify(body, null, 2) + '\n',
    ContentType: 'application/json',
    CacheControl: cacheControl,
  })
  return {
    async putJson(key, body, cacheControl) {
      await s3.send(new PutObjectCommand(putParams(key, body, cacheControl)))
    },
    async getJson(key) {
      return (await read(key))?.body ?? null
    },
    getJsonWithEtag: read,
    async putJsonIf(key, body, cacheControl, etag) {
      try {
        await s3.send(
          new PutObjectCommand({
            ...putParams(key, body, cacheControl),
            ...(etag === null ? { IfNoneMatch: '*' } : { IfMatch: etag }),
          }),
        )
        return true
      } catch (error) {
        const name = (error as Error).name
        // 412 (precondition lost) and 409 (a rival conditional write was in
        // flight) both mean "someone else wrote — re-read and retry".
        if (name === 'PreconditionFailed' || name === 'ConditionalRequestConflict') {
          return false
        }
        throw error
      }
    },
    async deletePrefix(prefix) {
      // Takedown enforcement (UNPUBLISH plan step 2/3): list + batch-delete
      // everything under trips/<id>/. Paginated so a photo-heavy trip clears
      // in ListObjectsV2-page batches (≤ 1,000 keys — the DeleteObjects cap).
      let deleted = 0
      let token: string | undefined
      do {
        const page = await s3.send(
          new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }),
        )
        const keys = (page.Contents ?? []).flatMap((object) =>
          object.Key !== undefined ? [object.Key] : [],
        )
        if (keys.length > 0) {
          await deleteBatch(keys, prefix)
          deleted += keys.length
        }
        token = page.NextContinuationToken
      } while (token)
      return deleted
    },
    async deleteKeys(keys) {
      for (let i = 0; i < keys.length; i += DELETE_BATCH) {
        await deleteBatch(keys.slice(i, i + DELETE_BATCH), 'the deleted events')
      }
    },
  }
}

/** The S3 archive (`events/…/event.json`) as an ArchiveReader. */
export function createS3ArchiveReader(s3: S3Client, bucket: string): ArchiveReader {
  return {
    async *listEventKeys() {
      let token: string | undefined
      do {
        const page = await s3.send(
          new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: 'events/',
            ContinuationToken: token,
          }),
        )
        for (const object of page.Contents ?? []) {
          if (object.Key?.endsWith('/event.json')) yield object.Key
        }
        token = page.NextContinuationToken
      } while (token)
    },
    async get(key) {
      const body = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
      return body.Body!.transformToString()
    },
  }
}
