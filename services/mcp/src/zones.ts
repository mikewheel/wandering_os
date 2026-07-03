import { GetCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { zoneListSchema, type PrivacyZone } from '@wos/shared'

/** Port for privacy-zone loading — injected so scrub tests never need DDB. */
export interface ZoneSource {
  load(): Promise<PrivacyZone[]>
}

/**
 * Zones live in the DDB zones table under OWNER/ZONES (same row the
 * `/v1/privacy-zones` API writes), so MCP scrubbing is retroactive (§4.6).
 * Malformed data throws — the scrub fails closed, privacy over availability.
 */
export function createDdbZoneSource(ddb: DynamoDBDocumentClient, table: string): ZoneSource {
  return {
    async load() {
      const result = await ddb.send(
        new GetCommand({ TableName: table, Key: { pk: 'OWNER', sk: 'ZONES' } }),
      )
      return zoneListSchema.parse({ zones: result.Item?.zones ?? [] }).zones
    },
  }
}

/** ~60 s cache per container (§7.3) — zone edits propagate within a minute. */
export function cachedZoneSource(
  source: ZoneSource,
  ttlMs = 60_000,
  now: () => number = Date.now,
): ZoneSource {
  let cache: { zones: PrivacyZone[]; at: number } | undefined
  return {
    async load() {
      if (cache && now() - cache.at < ttlMs) return cache.zones
      const zones = await source.load()
      cache = { zones, at: now() }
      return zones
    },
  }
}
