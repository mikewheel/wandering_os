import { ScanCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { TRIP_VISIBILITY_FIELDS, withheldReason, type WithheldReason } from '@wos/shared'
import type { WosRole } from './server.js'

/**
 * Port for the takedown overlay (UNPUBLISH plan step 4): the set of tripIds
 * this caller may not see. Injected — like ZoneSource — so scrub/tool tests
 * never need DDB. The ledger is authoritative on purpose: a graph property
 * would not survive `just replay`.
 */
export interface HiddenTripSource {
  load(): Promise<Set<string>>
}

/**
 * Every trip the ledger withholds from friends, with the reason: `hidden`
 * (unpublished with `DELETE /v1/trips/{tripId}`) or `held` (started with
 * "Publish while live" off and not yet ended or released, PRD §9.3).
 */
export interface WithheldTripSource {
  load(): Promise<Map<string, WithheldReason>>
}

/** The STATE fields the scan returns: the trip id and every field the shared rule reads. */
const PROJECTED_FIELDS = ['tripId', ...TRIP_VISIBILITY_FIELDS]

/**
 * Scan the ledger's STATE overlay rows for withheld trips. A scan is fine
 * here: trips number in the dozens at personal scale, the projection is the
 * fields the shared `withheldReason` rule reads, and the cached wrapper below
 * keeps this off the per-tool hot path. The scan returns every STATE row and
 * the rule decides, so a field or reason the rule gains needs no change
 * here. Failures throw — the filter fails closed, privacy over availability.
 */
export function createLedgerWithheldTripSource(
  ddb: DynamoDBDocumentClient,
  table: string,
): WithheldTripSource {
  return {
    async load() {
      const withheld = new Map<string, WithheldReason>()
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
          const reason = withheldReason(item)
          if (reason && typeof item.tripId === 'string') withheld.set(item.tripId, reason)
        }
        key = page.LastEvaluatedKey
      } while (key)
      return withheld
    },
  }
}

/** ~60 s cache per container — a takedown or a hold propagates within a minute (§7.3). */
export function cachedWithheldTripSource(
  source: WithheldTripSource,
  ttlMs = 60_000,
  now: () => number = Date.now,
): WithheldTripSource {
  let cache: { withheld: Map<string, WithheldReason>; at: number } | undefined
  return {
    async load() {
      if (cache && now() - cache.at < ttlMs) return cache.withheld
      const withheld = await source.load()
      cache = { withheld, at: now() }
      return withheld
    },
  }
}

/**
 * The trips one caller may not see. A held trip is withheld from friends and
 * anonymous callers only, so the owner's own AI client keeps working during
 * the trip. Every other reason, `hidden` and any reason the shared rule gains
 * later, withholds the trip from every tier, the owner included. An absent
 * role counts as the least-privileged tier.
 */
export function hiddenTripsFor(
  role: WosRole | undefined,
  source: WithheldTripSource,
): HiddenTripSource {
  return {
    async load() {
      const hidden = new Set<string>()
      for (const [tripId, reason] of await source.load()) {
        if (reason !== 'held' || role !== 'owner') hidden.add(tripId)
      }
      return hidden
    },
  }
}
