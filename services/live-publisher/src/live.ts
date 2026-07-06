import {
  createLogger,
  decodeKafkaEvent,
  envelopeSchema,
  type Logger,
} from '@wos/shared'
import { publishTrip, type BuildOptions, type PublishPorts } from '@wos/publisher'
import { isLiveStatsRecord, liveStatsRecordSchema, newestStats, type LiveStatsRecord } from './stats.js'
import type { MarkerStore } from './markers.js'

const defaultLog = createLogger('live-publisher')

/** The §16.7 #2 kill-switch lever: raise 45 s → 300 s to cut regeneration cost. */
export const DEFAULT_DEBOUNCE_SEC = 45

export function debounceSecFromEnv(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.WOS_DEBOUNCE_SEC
  if (raw === undefined) return DEFAULT_DEBOUNCE_SEC
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_DEBOUNCE_SEC
}

export interface LivePublisherDeps {
  /** the same ports the final-pass publisher uses — one core, two cadences */
  publish: PublishPorts
  markers: MarkerStore
  debounceSec: number
  now?: () => Date
  log?: Logger
}

interface TouchedTrip {
  hasStart: boolean
  hasEnd: boolean
  endedAt?: string
  stats?: LiveStatsRecord
}

/**
 * The live path (PRD §9.3): one consumer function (group `wos-live-publisher`)
 * fed by one ESM per topic — `wos.events.v1` and `wos.derived.v1` (the infra
 * creates a mapping per topic; see infra/lib/kafka-consumer.ts). Per batch:
 * for each trip touched,
 * regenerate `data.json` + `live.json` through the publisher core (zone scrub
 * included), debounced via a persisted `lastPublishedAt` marker —
 * trip_start/trip_end bypass the debounce, and trip_end regenerates with
 * status `archived` even before the graph-writer has caught up.
 *
 * Idempotency (§5.5): regeneration is a pure overwrite of the same keys from
 * the source of truth, so duplicate delivery is a no-op — a redelivered batch
 * either lands inside the debounce window (skipped) or rewrites identical
 * content.
 */
export function createLivePublisherHandler(deps: LivePublisherDeps) {
  const log = deps.log ?? defaultLog
  const now = deps.now ?? (() => new Date())

  return async (event: unknown): Promise<void> => {
    const records = decodeKafkaEvent(event as Parameters<typeof decodeKafkaEvent>[0])
    const touched = new Map<string, TouchedTrip>()
    const touch = (tripId: string): TouchedTrip => {
      let entry = touched.get(tripId)
      if (!entry) {
        entry = { hasStart: false, hasEnd: false }
        touched.set(tripId, entry)
      }
      return entry
    }

    for (const record of records) {
      const parsed: unknown = JSON.parse(record.value)
      if (isLiveStatsRecord(parsed)) {
        const stats = liveStatsRecordSchema.safeParse(parsed)
        if (!stats.success) {
          // Stats are an ephemeral garnish — a bad record must not DLT the page.
          log.warn('unparseable live_stats record ignored', {
            topic: record.topic,
            offset: record.offset,
            issue: stats.error.issues[0]?.message,
          })
          continue
        }
        const entry = touch(stats.data.tripId)
        entry.stats = newestStats(entry.stats, stats.data)
        continue
      }
      // anything else must be an envelope; poison throws → ESM retry → DLT
      const envelope = envelopeSchema.parse(parsed)
      if (envelope.tripId === null) continue // nothing to publish for untripped events
      const entry = touch(envelope.tripId)
      if (envelope.type === 'trip_start') entry.hasStart = true
      if (envelope.type === 'trip_end') {
        entry.hasEnd = true
        entry.endedAt = envelope.createdAt
      }
    }

    for (const [tripId, entry] of touched) {
      const marker = (await deps.markers.get(tripId)) ?? {}
      const mergedStats = newestStats(marker.stats, entry.stats)
      const bypass = entry.hasStart || entry.hasEnd
      const nowMs = now().getTime()
      const lastMs =
        marker.lastPublishedAt !== undefined ? Date.parse(marker.lastPublishedAt) : undefined

      if (!bypass && lastMs !== undefined && nowMs - lastMs < deps.debounceSec * 1000) {
        // Debounced — but never lose the freshest Flink stats. mergeStats is
        // race-safe against the concurrent events-topic invocation.
        if (entry.stats && mergedStats) {
          await deps.markers.mergeStats(tripId, mergedStats)
        }
        log.info('debounced', {
          tripId,
          ageSec: (nowMs - lastMs) / 1000,
          debounceSec: deps.debounceSec,
        })
        continue
      }

      const opts: BuildOptions = {
        ...(entry.hasEnd
          ? { statusOverride: 'archived' as const, endedAtOverride: entry.endedAt }
          : {}),
        ...(mergedStats
          ? {
              liveStats: {
                ...(mergedStats.km !== undefined ? { km: mergedStats.km } : {}),
                ...(mergedStats.events !== undefined ? { events: mergedStats.events } : {}),
                ...(mergedStats.paceMinPerKm !== undefined
                  ? { paceMinPerKm: mergedStats.paceMinPerKm }
                  : {}),
              },
            }
          : {}),
      }
      const result = await publishTrip(tripId, deps.publish, opts)
      if (result.status === 'hidden') {
        // Takedown overlay (UNPUBLISH plan): the core already deleted any
        // residual trips/<id>/* objects and wrote nothing. Capture continues
        // while hidden — DELETE is a web-visibility verb, not a trip-lifecycle
        // verb — so keep the debounce marker fresh to avoid re-running the
        // sweep on every live event burst.
        await deps.markers.put(tripId, {
          lastPublishedAt: new Date(nowMs).toISOString(),
          ...(mergedStats ? { stats: mergedStats } : {}),
        })
        log.info('hidden — takedown enforced, no page regenerated', {
          tripId,
          deletedObjects: result.deletedObjects,
        })
        continue
      }
      await deps.markers.put(tripId, {
        lastPublishedAt: new Date(nowMs).toISOString(),
        headEventId: result.headEventId,
        ...(mergedStats ? { stats: mergedStats } : {}),
      })
      log.info('regenerated', {
        tripId,
        status: result.status,
        headEventId: result.headEventId,
        events: result.events,
        routePoints: result.routePoints,
      })
    }
  }
}
