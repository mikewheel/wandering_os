import { ScanCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'

/**
 * Port for the takedown overlay (UNPUBLISH plan step 4): the set of tripIds
 * whose ledger TRIP#<id>/STATE row carries `visibility: 'hidden'`, or the
 * `deletedAt` tombstone of a deleted trip (shared/src/tripTombstones.ts). Injected —
 * like ZoneSource — so scrub/tool tests never need DDB. The ledger is
 * authoritative on purpose: a graph property would not survive `just replay`.
 */
export interface HiddenTripSource {
  load(): Promise<Set<string>>
}

/**
 * Scan the ledger's STATE overlay rows for hidden trips. A scan is fine here:
 * trips number in the dozens at personal scale, the filter projects only
 * tripId, and the cached wrapper below keeps this off the per-tool hot path.
 * Failures throw — the filter fails closed, privacy over availability.
 */
export function createLedgerHiddenTripSource(
  ddb: DynamoDBDocumentClient,
  table: string,
): HiddenTripSource {
  return {
    async load() {
      const hidden = new Set<string>()
      let key: Record<string, unknown> | undefined
      do {
        const page = await ddb.send(
          new ScanCommand({
            TableName: table,
            FilterExpression:
              'begins_with(pk, :trip) AND sk = :state AND (visibility = :hidden OR attribute_exists(deletedAt))',
            ExpressionAttributeValues: {
              ':trip': 'TRIP#',
              ':state': 'STATE',
              ':hidden': 'hidden',
            },
            ProjectionExpression: 'tripId',
            ExclusiveStartKey: key,
          }),
        )
        for (const item of page.Items ?? []) {
          if (typeof item.tripId === 'string') hidden.add(item.tripId)
        }
        key = page.LastEvaluatedKey
      } while (key)
      return hidden
    },
  }
}

/** ~60 s cache per container — a takedown propagates within a minute (§7.3). */
export function cachedHiddenTripSource(
  source: HiddenTripSource,
  ttlMs = 60_000,
  now: () => number = Date.now,
): HiddenTripSource {
  let cache: { hidden: Set<string>; at: number } | undefined
  return {
    async load() {
      if (cache && now() - cache.at < ttlMs) return cache.hidden
      const hidden = await source.load()
      cache = { hidden, at: now() }
      return hidden
    },
  }
}
