import { GetCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import type { Envelope } from './schema.js'

/**
 * Deleted trips. A `trip_delete` event removes a whole trip from the graph,
 * the published pages, the atlas and MCP. The S3 archive keeps every event of
 * the trip, so the deletion holds through two records: the archived
 * `trip_delete`, and the tombstone `deletedAt` on the trip's ledger row
 * `TRIP#<tripId>/STATE`. The tombstone is written together with
 * `visibility: hidden`, so every guard for a hidden trip applies from that
 * moment.
 *
 * Three writers record it, before anything else happens to the trip: the
 * produce function before the event reaches Kafka, `just replay` before it
 * sends anything, and the graph-writer when it handles the event. The first
 * time recorded is kept.
 */
export interface TripTombstoneStore {
  /** Mark the trip deleted at `at` (ISO 8601) and hide it. A repeat keeps the first time. */
  record(tripId: string, at: string): Promise<void>
  /** Whether the trip has a tombstone. Reads are strongly consistent. */
  isDeleted(tripId: string): Promise<boolean>
}

/** The trips that a set of envelopes, such as the archive, holds a `trip_delete` for. */
export function deletedTripIds(all: Iterable<Envelope>): Set<string> {
  const deleted = new Set<string>()
  for (const env of all) {
    if (env.type === 'trip_delete' && env.tripId !== null) deleted.add(env.tripId)
  }
  return deleted
}

const stateKey = (tripId: string) => ({ pk: `TRIP#${tripId}`, sk: 'STATE' })

export function createDdbTripTombstoneStore(
  ddb: DynamoDBDocumentClient,
  table: string,
): TripTombstoneStore {
  return {
    async record(tripId, at) {
      await ddb.send(
        new UpdateCommand({
          TableName: table,
          Key: stateKey(tripId),
          // tripId too, for a trip the ledger has not seen: MCP's hidden set reads it
          UpdateExpression:
            'SET tripId = :tripId, deletedAt = if_not_exists(deletedAt, :at), visibility = :hidden',
          ExpressionAttributeValues: {
            ':tripId': tripId,
            ':at': new Date(at).toISOString(),
            ':hidden': 'hidden',
          },
        }),
      )
    },

    async isDeleted(tripId) {
      const { Item } = await ddb.send(
        new GetCommand({
          TableName: table,
          Key: stateKey(tripId),
          ConsistentRead: true,
          ProjectionExpression: 'deletedAt',
        }),
      )
      return Item?.deletedAt !== undefined
    },
  }
}

/** In-memory store for tests and dry runs. */
export function createMemoryTripTombstoneStore(): TripTombstoneStore & {
  deletedAt: Map<string, string>
} {
  const deletedAt = new Map<string, string>()
  return {
    deletedAt,
    async record(tripId, at) {
      if (!deletedAt.has(tripId)) deletedAt.set(tripId, new Date(at).toISOString())
    },
    async isDeleted(tripId) {
      return deletedAt.has(tripId)
    },
  }
}
