import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { readTripsAndDeletes, type DeletedEvent, type WithheldReason } from '@wos/shared'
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
 * Reads the trips and the deletes from the ledger in one scan, which the
 * cached wrapper below keeps off the per-tool hot path. The scan returns every
 * trip and `mcpWithheldReason` decides, so a field or reason the shared rule
 * gains needs no change here. Failures throw — the filters fail closed,
 * privacy over availability.
 */
export function createLedgerScanSource(ddb: DynamoDBDocumentClient, table: string): LedgerScanSource {
  return {
    async load() {
      const { trips, deletedEvents } = await readTripsAndDeletes(ddb, table)
      return {
        trips: new Map(trips.map((trip) => [trip.tripId, mcpWithheldReason(trip)])),
        deletedEvents,
      }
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
