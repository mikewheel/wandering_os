import { ScanCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { TRIP_VISIBILITY_FIELDS } from './envelope.js'
import {
  DELETED_EVENT_FIELDS,
  deletedEventOf,
  REVISION_PK_PREFIX,
  type DeletedEvent,
} from './revisions.js'

/**
 * The fields of a `TRIP#<tripId>/STATE` row that the readers below return:
 * the trip's id, name and status, and every field the visibility rule reads,
 * so a field the rule gains reaches every caller.
 */
export const TRIP_STATE_FIELDS = ['tripId', 'name', 'status', ...TRIP_VISIBILITY_FIELDS] as const

/** A STATE row with these fields. */
export type TripStateRow = Partial<Record<(typeof TRIP_STATE_FIELDS)[number], unknown>> & {
  tripId: string
}

const SCANNED_FIELDS = [...new Set([...TRIP_STATE_FIELDS, ...DELETED_EVENT_FIELDS])]

/**
 * Every `TRIP#<tripId>/STATE` row of the ledger, with the fields in
 * `TRIP_STATE_FIELDS`, and every event with an `event_delete`, in no
 * particular order. A STATE row without a string `tripId` is left out. A
 * failing read throws.
 *
 * Both come from one paginated Scan. DynamoDB reads the whole table before
 * the filter and bills for what it reads, so the deletes cost nothing beyond
 * the trips, and a call costs more as the ledger gains events.
 */
export async function readTripsAndDeletes(
  ddb: DynamoDBDocumentClient,
  table: string,
): Promise<{ trips: TripStateRow[]; deletedEvents: DeletedEvent[] }> {
  const trips: TripStateRow[] = []
  const deletedEvents: DeletedEvent[] = []
  let startKey: Record<string, unknown> | undefined
  do {
    const page = await ddb.send(
      new ScanCommand({
        TableName: table,
        FilterExpression:
          '(begins_with(pk, :trip) AND sk = :state) OR (begins_with(pk, :revision) AND attribute_exists(deletedAt))',
        ExpressionAttributeValues: {
          ':trip': 'TRIP#',
          ':state': 'STATE',
          ':revision': REVISION_PK_PREFIX,
        },
        // `name` and `status` are DynamoDB reserved words
        ProjectionExpression: SCANNED_FIELDS.map((_, i) => `#f${i}`).join(', '),
        ExpressionAttributeNames: Object.fromEntries(
          SCANNED_FIELDS.map((field, i) => [`#f${i}`, field]),
        ),
        ExclusiveStartKey: startKey,
      }),
    )
    for (const item of page.Items ?? []) {
      const deletedEvent = deletedEventOf(item)
      const { pk: _pk, sk: _sk, ...state } = item
      if (deletedEvent) deletedEvents.push(deletedEvent)
      else if (typeof state.tripId === 'string') trips.push(state as TripStateRow)
    }
    startKey = page.LastEvaluatedKey
  } while (startKey)
  return { trips, deletedEvents }
}

/** The STATE rows of `readTripsAndDeletes`. */
export async function readTripStates(
  ddb: DynamoDBDocumentClient,
  table: string,
): Promise<TripStateRow[]> {
  return (await readTripsAndDeletes(ddb, table)).trips
}
