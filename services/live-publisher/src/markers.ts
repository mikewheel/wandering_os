import { GetCommand, PutCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import type { LiveStatsRecord } from './stats.js'

/**
 * Per-trip publish marker (PRD §9.3): the debounce timestamp plus the
 * last-known `live_stats.v1` record. Kept as one DynamoDB item in the ledger
 * table — `TRIP#<tripId>/PUBLISH`, right next to the §5.7 `TRIP#<id>/STATE`
 * row — so no new table and no S3 sidecar read on every batch. (Documented
 * choice: DDB over an S3 sidecar because the read sits on the hot path of
 * every consumer invocation and must not fight CloudFront caching.)
 */
export interface PublishMarker {
  lastPublishedAt?: string
  headEventId?: string
  stats?: LiveStatsRecord
  /**
   * Trailing-edge flag for the atlas sentinel (`TRIP#__atlas__`, PRD §9.7):
   * strays have no trip_end-style finalizer, so a touch absorbed by the
   * debounce window is deferred here — never dropped — and flushed by the
   * next invocation once the window has elapsed. Cleared by the publish put.
   */
  pendingSince?: string
}

export interface MarkerStore {
  get(tripId: string): Promise<PublishMarker | undefined>
  put(tripId: string, marker: PublishMarker): Promise<void>
  /**
   * Race-safe stats refresh: the two ESMs (events + derived topics) invoke
   * the handler concurrently, and a full-item put from one could clobber a
   * newer stats window written by the other. Newest windowEnd wins.
   */
  mergeStats(tripId: string, stats: LiveStatsRecord): Promise<void>
}

export function createDdbMarkerStore(
  ddb: DynamoDBDocumentClient,
  table: string,
): MarkerStore {
  return {
    async get(tripId) {
      const result = await ddb.send(
        new GetCommand({ TableName: table, Key: { pk: `TRIP#${tripId}`, sk: 'PUBLISH' } }),
      )
      if (!result.Item) return undefined
      const { pk: _pk, sk: _sk, ...marker } = result.Item
      return marker as PublishMarker
    },
    async put(tripId, marker) {
      await ddb.send(
        new PutCommand({
          TableName: table,
          Item: { pk: `TRIP#${tripId}`, sk: 'PUBLISH', ...marker },
        }),
      )
    },
    async mergeStats(tripId, stats) {
      try {
        await ddb.send(
          new UpdateCommand({
            TableName: table,
            Key: { pk: `TRIP#${tripId}`, sk: 'PUBLISH' },
            UpdateExpression: 'SET stats = :stats',
            ConditionExpression:
              'attribute_not_exists(stats) OR stats.windowEnd < :windowEnd',
            ExpressionAttributeValues: { ':stats': stats, ':windowEnd': stats.windowEnd },
          }),
        )
      } catch (err) {
        if (err instanceof Error && err.name === 'ConditionalCheckFailedException') {
          return // a newer window is already stored — nothing to do
        }
        throw err
      }
    },
  }
}

export function createMemoryMarkerStore(): MarkerStore & {
  markers: Map<string, PublishMarker>
} {
  const markers = new Map<string, PublishMarker>()
  return {
    markers,
    async get(tripId) {
      const marker = markers.get(tripId)
      return marker ? structuredClone(marker) : undefined
    },
    async put(tripId, marker) {
      markers.set(tripId, structuredClone(marker))
    },
    async mergeStats(tripId, stats) {
      const existing = markers.get(tripId) ?? {}
      if (existing.stats === undefined || existing.stats.windowEnd < stats.windowEnd) {
        markers.set(tripId, structuredClone({ ...existing, stats }))
      }
    },
  }
}
