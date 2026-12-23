import { ScanCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import {
  DELETED_EVENT_FIELDS,
  deletedEventOf,
  REVISION_PK_PREFIX,
  TRIP_VISIBILITY_FIELDS,
  type DeletedEvent,
  type WithheldReason,
} from '@wos/shared'
import { mcpWithheldReason } from './hiddenTrips.js'

/** What the MCP server withholds although the graph may hold it, from one scan of the ledger. */
export interface LedgerScan {
  /**
   * Every trip with a STATE row, and why the ledger withholds it from friends:
   * `deleted` (removed by a `trip_delete`), `hidden` (unpublished with
   * `DELETE /v1/trips/{tripId}`) or `held` (started with "Publish while live"
   * off and not yet ended or released, PRD §9.3, or with its `trip_start` not
   * stored yet). `null` means friends may see it.
   */
  trips: ReadonlyMap<string, WithheldReason | null>
  /** Every event with an `event_delete`, whether or not the graph has applied it yet. */
  deletedEvents: readonly DeletedEvent[]
}

export interface LedgerScanSource {
  load(): Promise<LedgerScan>
}

/**
 * The attributes the scan returns: a trip's id, and every field the shared
 * rules read from a STATE row and from the row of a deleted event.
 */
const PROJECTED_FIELDS = [
  ...new Set(['tripId', ...TRIP_VISIBILITY_FIELDS, ...DELETED_EVENT_FIELDS]),
]

/**
 * Scan the ledger for the trips' STATE rows and the deleted events' `REV#`
 * rows. DynamoDB reads the whole table before the filter, so the deletes cost
 * nothing beyond the trips, and the cached wrapper below keeps the scan off
 * the per-tool hot path. The scan returns every STATE row and
 * `mcpWithheldReason` decides, so a field or reason the shared rule gains
 * needs no change here. Failures throw — the filters fail closed, privacy
 * over availability.
 */
export function createLedgerScanSource(ddb: DynamoDBDocumentClient, table: string): LedgerScanSource {
  return {
    async load() {
      const trips = new Map<string, WithheldReason | null>()
      const deletedEvents: DeletedEvent[] = []
      let key: Record<string, unknown> | undefined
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
            // placeholders, so a field named like a DynamoDB reserved word still works
            ProjectionExpression: PROJECTED_FIELDS.map((_, i) => `#f${i}`).join(', '),
            ExpressionAttributeNames: Object.fromEntries(
              PROJECTED_FIELDS.map((field, i) => [`#f${i}`, field]),
            ),
            ExclusiveStartKey: key,
          }),
        )
        for (const item of page.Items ?? []) {
          const deletedEvent = deletedEventOf(item)
          if (deletedEvent) deletedEvents.push(deletedEvent)
          else if (typeof item.tripId === 'string') trips.set(item.tripId, mcpWithheldReason(item))
        }
        key = page.LastEvaluatedKey
      } while (key)
      return { trips, deletedEvents }
    },
  }
}

/**
 * ~60 s cache per container — a takedown, a hold or a delete propagates within
 * a minute (§7.3). Loads that overlap on a cold cache share one scan, and a
 * failed scan is not kept, so the next load scans again.
 */
export function cachedLedgerScanSource(
  source: LedgerScanSource,
  ttlMs = 60_000,
  now: () => number = Date.now,
): LedgerScanSource {
  let cache: { scan: LedgerScan; at: number } | undefined
  let running: Promise<LedgerScan> | undefined
  return {
    async load() {
      if (cache && now() - cache.at < ttlMs) return cache.scan
      running ??= source
        .load()
        .then((scan) => {
          cache = { scan, at: now() }
          return scan
        })
        .finally(() => {
          running = undefined
        })
      return running
    },
  }
}
