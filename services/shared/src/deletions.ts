import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { createDdbRevisionStore } from './revisions.js'
import { createDdbTripTombstoneStore } from './tripTombstones.js'

/**
 * Whether the owner has deleted one of these events of a trip, or the whole
 * trip. A null `tripId` is for events outside every trip.
 */
export type DeletionCheck = (tripId: string | null, ...eventIds: string[]) => Promise<boolean>

/** Reads the ledger, which has a delete before the event of the delete reaches Kafka. */
export function createDdbDeletionCheck(ddb: DynamoDBDocumentClient, table: string): DeletionCheck {
  const trips = createDdbTripTombstoneStore(ddb, table)
  const revisions = createDdbRevisionStore(ddb, table)
  return async (tripId, ...eventIds) => {
    const [trip, events] = await Promise.all([
      tripId === null ? false : trips.isDeleted(tripId),
      Promise.all(eventIds.map((eventId) => revisions.get(tripId, eventId))),
    ])
    return trip || events.some((event) => event?.deleted)
  }
}
