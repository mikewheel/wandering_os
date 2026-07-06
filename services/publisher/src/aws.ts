import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3'
import { GetCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { zoneListSchema, type PrivacyZone } from '@wos/shared'
import type { ArchiveReader } from './source.js'
import type { TripVisibility, WebWriter } from './core.js'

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
 * TRIP#<id>/STATE.visibility from the ledger — the durable takedown overlay
 * the trips API writes (UNPUBLISH plan). Absent item or absent flag = visible,
 * so nothing existing changes.
 */
export function createDdbVisibilityLoader(
  ddb: DynamoDBDocumentClient,
  table: string,
): (tripId: string) => Promise<TripVisibility> {
  return async (tripId) => {
    const result = await ddb.send(
      new GetCommand({ TableName: table, Key: { pk: `TRIP#${tripId}`, sk: 'STATE' } }),
    )
    return result.Item?.visibility === 'hidden' ? 'hidden' : 'visible'
  }
}

/** data.json/live.json into the web bucket; Cache-Control rides the object. */
export function createS3WebWriter(s3: S3Client, bucket: string): WebWriter {
  return {
    async putJson(key, body, cacheControl) {
      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: JSON.stringify(body, null, 2) + '\n',
          ContentType: 'application/json',
          CacheControl: cacheControl,
        }),
      )
    },
    async getJson(key) {
      let raw: string
      try {
        const result = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
        raw = await result.Body!.transformToString()
      } catch (error) {
        // absent is a normal state (first publish ever) — real faults surface
        if ((error as Error).name === 'NoSuchKey') return null
        throw error
      }
      try {
        return JSON.parse(raw) as unknown
      } catch {
        return null // a corrupt object must never block a publish — rebuild instead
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
          object.Key !== undefined ? [{ Key: object.Key }] : [],
        )
        if (keys.length > 0) {
          const result = await s3.send(
            new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys, Quiet: true } }),
          )
          // Quiet mode resolves even when keys fail — per-key failures arrive
          // ONLY in Errors. Throw so the takedown λ fails and the async-invoke
          // retry re-sweeps; counting them as deleted would report residuals
          // gone while the objects stay publicly fetchable.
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
      return deleted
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
