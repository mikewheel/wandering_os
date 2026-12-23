import type { Logger } from '@wos/shared'
import type { WebWriter } from './core.js'
import {
  tripsIndexEntrySchema,
  type TripsIndex,
  type TripsIndexEntry,
} from './schema.js'
import { updateJson } from './updateJson.js'

/** Where the trip listing publishes inside the web bucket. */
export const TRIPS_INDEX_KEY = 'trips/index.json'

/**
 * Mutable listing — same 30 s class as data.json (PRD §9.3), NOT the immutable
 * asset TTL the rest of trips/* rides on (web-stack carves out a matching
 * CloudFront behavior for this exact key).
 */
export const TRIPS_INDEX_CACHE = 'public, max-age=30'

/**
 * Read whatever is at trips/index.json into a valid index, salvaging what can
 * be salvaged: a corrupt or foreign object must degrade the listing, never
 * block a publish. Dropped entries self-heal — every publish re-upserts its
 * own trip, so a lost entry reappears the next time that trip publishes.
 */
export function parseTripsIndex(raw: unknown): TripsIndex {
  const trips = (raw as { trips?: unknown } | null)?.trips
  if (!Array.isArray(trips)) return { trips: [] }
  return {
    trips: trips.flatMap((candidate) => {
      const entry = tripsIndexEntrySchema.safeParse(candidate)
      return entry.success ? [entry.data] : []
    }),
  }
}

/** Newest trip first; id tie-break keeps the order deterministic. */
const byStartedAtDesc = (a: TripsIndexEntry, b: TripsIndexEntry): number =>
  b.startedAt.localeCompare(a.startedAt) || a.id.localeCompare(b.id)

/**
 * Upsert one trip into the (possibly absent/corrupt) existing index.
 * `changed` compares against the raw stored object so identical re-publishes
 * skip the write entirely — that is what keeps the Kafka-driven live path
 * idempotent under duplicate delivery.
 */
export function upsertTripsIndex(
  existing: unknown,
  entry: TripsIndexEntry,
): { index: TripsIndex; changed: boolean } {
  const current = parseTripsIndex(existing)
  const index: TripsIndex = {
    trips: [...current.trips.filter((t) => t.id !== entry.id), entry].sort(byStartedAtDesc),
  }
  return { index, changed: JSON.stringify(existing) !== JSON.stringify(index) }
}

/**
 * Drop one trip from the listing (UNPUBLISH plan: a hidden trip must leave
 * every friend-facing surface, the footer switcher included). Same salvage +
 * `changed` gate semantics as `upsertTripsIndex`, so a hidden trip re-run
 * through either publisher stays a no-op under duplicate delivery.
 */
export function removeFromTripsIndex(
  existing: unknown,
  tripId: string,
): { index: TripsIndex; changed: boolean } {
  const current = parseTripsIndex(existing)
  const index: TripsIndex = { trips: current.trips.filter((t) => t.id !== tripId) }
  return { index, changed: index.trips.length !== current.trips.length }
}

/**
 * The one write path of trips/index.json. Every publish and takedown of any
 * trip changes the file, so the write is conditional: a publish that read the
 * index before another trip was taken down re-reads it instead of listing
 * that trip again.
 */
export const updateTripsIndex = (
  writer: WebWriter,
  mutate: (existing: unknown) => { index: TripsIndex; changed: boolean },
  log?: Logger,
): Promise<{ index: TripsIndex; changed: boolean }> =>
  updateJson(
    writer,
    { key: TRIPS_INDEX_KEY, cacheControl: TRIPS_INDEX_CACHE, bodyOf: ({ index }) => index },
    mutate,
    log,
  )
