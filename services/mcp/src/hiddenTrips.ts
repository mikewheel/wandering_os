import { ScanCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import {
  TRIP_VISIBILITY_FIELDS,
  tripStartStored,
  withheldReason,
  type TripVisibilityState,
  type WithheldReason,
} from '@wos/shared'
import type { WosRole } from './server.js'

/**
 * Port for the takedown overlay (UNPUBLISH plan step 4): the set of tripIds
 * this caller may not see. Injected — like ZoneSource — so scrub/tool tests
 * never need DDB. The ledger is authoritative on purpose: a graph property
 * would not survive `just replay`.
 */
export interface HiddenTripSource {
  load(): Promise<Set<string>>
  /**
   * Friends and anonymous callers: the only trips they may see, those whose
   * STATE row the cached scan shows as visible. A trip outside the set, such
   * as one whose row the scan does not have yet, is withheld. Absent for the
   * owner. `createWosMcpServer` treats it as empty for any other role, an
   * absent role included, so a source without it withholds every trip.
   */
  visible?(): Promise<Set<string>>
}

/**
 * Every trip with a STATE row in the ledger, and why the ledger withholds it
 * from friends: `deleted` (removed by a `trip_delete`), `hidden` (unpublished
 * with `DELETE /v1/trips/{tripId}`) or `held` (started with "Publish while
 * live" off and not yet ended or released, PRD §9.3, or with its `trip_start`
 * not stored yet). `null` means friends may see it.
 */
export interface WithheldTripSource {
  load(): Promise<Map<string, WithheldReason | null>>
}

/** The STATE fields the scan returns: the trip id and every field the shared rule reads. */
const PROJECTED_FIELDS = ['tripId', ...TRIP_VISIBILITY_FIELDS]

/**
 * Why the MCP server withholds a trip, from a STATE row: the shared
 * `withheldReason`, and a trip whose `trip_start` is not stored yet counts as
 * held. Its events can reach the graph first, as when the outbox sends a
 * trip's fixes before its `trip_start`, and that `trip_start` can hold the
 * trip.
 */
export function mcpWithheldReason(state: TripVisibilityState): WithheldReason | null {
  return withheldReason(state) ?? (tripStartStored(state) ? null : 'held')
}

/**
 * Scan the ledger's STATE overlay rows and classify each trip. A scan is fine
 * here: trips number in the dozens at personal scale, the projection is the
 * fields the shared rule reads, and the cached wrapper below keeps this off
 * the per-tool hot path. The scan returns every STATE row and
 * `mcpWithheldReason` decides, so a field or reason the shared rule gains
 * needs no change here. Failures throw — the filter fails closed, privacy
 * over availability.
 */
export function createLedgerWithheldTripSource(
  ddb: DynamoDBDocumentClient,
  table: string,
): WithheldTripSource {
  return {
    async load() {
      const withheld = new Map<string, WithheldReason | null>()
      let key: Record<string, unknown> | undefined
      do {
        const page = await ddb.send(
          new ScanCommand({
            TableName: table,
            FilterExpression: 'begins_with(pk, :trip) AND sk = :state',
            ExpressionAttributeValues: { ':trip': 'TRIP#', ':state': 'STATE' },
            // placeholders, so a field named like a DynamoDB reserved word still works
            ProjectionExpression: PROJECTED_FIELDS.map((_, i) => `#f${i}`).join(', '),
            ExpressionAttributeNames: Object.fromEntries(
              PROJECTED_FIELDS.map((field, i) => [`#f${i}`, field]),
            ),
            ExclusiveStartKey: key,
          }),
        )
        for (const item of page.Items ?? []) {
          if (typeof item.tripId === 'string') withheld.set(item.tripId, mcpWithheldReason(item))
        }
        key = page.LastEvaluatedKey
      } while (key)
      return withheld
    },
  }
}

/**
 * ~60 s cache per container — a takedown or a hold propagates within a minute
 * (§7.3). Loads that overlap on a cold cache share one scan, and a failed scan
 * is not kept, so the next load scans again.
 */
export function cachedWithheldTripSource(
  source: WithheldTripSource,
  ttlMs = 60_000,
  now: () => number = Date.now,
): WithheldTripSource {
  let cache: { withheld: Map<string, WithheldReason | null>; at: number } | undefined
  let scan: Promise<Map<string, WithheldReason | null>> | undefined
  return {
    async load() {
      if (cache && now() - cache.at < ttlMs) return cache.withheld
      scan ??= source
        .load()
        .then((withheld) => {
          cache = { withheld, at: now() }
          return withheld
        })
        .finally(() => {
          scan = undefined
        })
      return scan
    },
  }
}

/**
 * The trips one caller may not see. A held trip is withheld from friends and
 * anonymous callers only, so the owner's own AI client keeps working during
 * the trip. Every other reason, `deleted`, `hidden` and any reason the shared
 * rule gains later, withholds the trip from every tier, the owner included.
 * Friends and anonymous callers see only the trips whose STATE row the scan
 * shows as visible, so a trip with no row in the cached scan is withheld from
 * them too. An absent role counts as the least-privileged tier.
 */
export function hiddenTripsFor(
  role: WosRole | undefined,
  source: WithheldTripSource,
): HiddenTripSource {
  const hidden: HiddenTripSource = {
    async load() {
      const ids = new Set<string>()
      for (const [tripId, reason] of await source.load()) {
        if (reason !== null && (reason !== 'held' || role !== 'owner')) ids.add(tripId)
      }
      return ids
    },
  }
  if (role === 'owner') return hidden
  return {
    ...hidden,
    async visible() {
      const ids = new Set<string>()
      for (const [tripId, reason] of await source.load()) {
        if (reason === null) ids.add(tripId)
      }
      return ids
    },
  }
}
