import {
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3'
import { GetCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { zoneListSchema, type PrivacyZone } from '@wos/shared'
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
 * UNPUBLISH visibility overlay (docs/UNPUBLISH_PLAN.md): ledger
 * `TRIP#<id>/STATE` `visibility` field. Absent item, absent field, or a
 * missing table (the flag's writer lands in a sibling PR — this read
 * tolerates a world where the table does not exist yet) all mean visible.
 * Any OTHER read failure (IAM, throttle, network) throws — fail CLOSED: the
 * publish attempt fails and retries later via the ESM/CLI rather than
 * silently re-exposing an owner-hidden trip on the fully-public atlas.
 */
export function createDdbVisibilityLoader(
  ddb: DynamoDBDocumentClient,
  table: string,
): (tripId: string) => Promise<boolean> {
  return async (tripId) => {
    try {
      const result = await ddb.send(
        new GetCommand({ TableName: table, Key: { pk: `TRIP#${tripId}`, sk: 'STATE' } }),
      )
      return result.Item?.visibility === 'hidden'
    } catch (error) {
      // table not wired yet = visible; everything else surfaces
      if ((error as Error).name === 'ResourceNotFoundException') return false
      throw error
    }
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
