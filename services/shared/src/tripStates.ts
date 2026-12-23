import { ScanCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { TRIP_VISIBILITY_FIELDS } from './envelope.js'

/**
 * The fields of a `TRIP#<tripId>/STATE` row that `readTripStates` returns:
 * the trip's id, name and status, and every field the visibility rule reads,
 * so a field the rule gains reaches every caller.
 */
export const TRIP_STATE_FIELDS = ['tripId', 'name', 'status', ...TRIP_VISIBILITY_FIELDS] as const

/** A STATE row as `readTripStates` returns it. */
export type TripStateRow = Partial<Record<(typeof TRIP_STATE_FIELDS)[number], unknown>> & {
  tripId: string
}

/**
 * Every `TRIP#<tripId>/STATE` row of the ledger, with the fields in
 * `TRIP_STATE_FIELDS`, in no particular order. A row without a string
 * `tripId` is left out. A failing read throws.
 *
 * The rows are read with a paginated Scan. DynamoDB reads the whole table
 * before the filter and bills for what it reads, so the cost of a call grows
 * with the number of events in the ledger, not with the number of trips.
 */
export async function readTripStates(
  ddb: DynamoDBDocumentClient,
  table: string,
): Promise<TripStateRow[]> {
  const rows: TripStateRow[] = []
  let startKey: Record<string, unknown> | undefined
  do {
    const page = await ddb.send(
      new ScanCommand({
        TableName: table,
        FilterExpression: 'begins_with(pk, :trip) AND sk = :state',
        ExpressionAttributeValues: { ':trip': 'TRIP#', ':state': 'STATE' },
        // `name` and `status` are DynamoDB reserved words
        ProjectionExpression: TRIP_STATE_FIELDS.map((_, i) => `#f${i}`).join(', '),
        ExpressionAttributeNames: Object.fromEntries(
          TRIP_STATE_FIELDS.map((field, i) => [`#f${i}`, field]),
        ),
        ExclusiveStartKey: startKey,
      }),
    )
    for (const item of page.Items ?? []) {
      if (typeof item.tripId === 'string') rows.push(item as TripStateRow)
    }
    startKey = page.LastEvaluatedKey
  } while (startKey)
  return rows
}
