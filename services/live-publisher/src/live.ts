import {
  createLogger,
  decodeKafkaEvent,
  envelopeSchema,
  type Logger,
} from '@wos/shared'
import {
  PUBLISHED_EVENT_TYPES,
  publishAtlasStrays,
  publishTrip,
  type BuildOptions,
  type PublishPorts,
  type StraySource,
} from '@wos/publisher'
import { isLiveStatsRecord, liveStatsRecordSchema, newestStats, type LiveStatsRecord } from './stats.js'
import type { MarkerStore } from './markers.js'

const defaultLog = createLogger('live-publisher')

/** The §16.7 #2 kill-switch lever: raise 45 s → 300 s to cut regeneration cost. */
export const DEFAULT_DEBOUNCE_SEC = 45

/**
 * Sentinel touched-key for the atlas stray half (PRD §9.7): untripped events
 * have no trip page to regenerate, but they DO have a destination now —
 * atlas/data.json. The debounce marker reuses the ledger row pattern
 * (`pk=TRIP#__atlas__, sk=PUBLISH`), so the §16.7 WOS_DEBOUNCE_SEC lever
 * throttles stray regeneration exactly like trip pages.
 */
export const ATLAS_TOUCH_ID = '__atlas__'

/** Only whitelisted types can change the atlas — others never schedule work. */
const PUBLISHED_TYPE_SET = new Set<string>(PUBLISHED_EVENT_TYPES)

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
  /** untripped events for the atlas strays (graph primary, archive fallback) */
  strays: StraySource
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
 * status `archived` even before the graph-writer has caught up. Untripped
 * envelopes of whitelisted types schedule the same debounced regeneration for
 * the atlas strays (§9.7) under the ATLAS_TOUCH_ID sentinel — with one
 * difference: strays have no trip_end-style finalizer, so their debounce
 * defers instead of skipping (a `pendingSince` flag on the sentinel marker,
 * flushed by the next invocation past the window).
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
      if (envelope.tripId === null) {
        // Untripped strays publish onto the homepage atlas (§9.7): schedule a
        // debounced regeneration of the strays half. Non-whitelisted types
        // can never change the atlas, so they schedule nothing.
        if (PUBLISHED_TYPE_SET.has(envelope.type)) touch(ATLAS_TOUCH_ID)
        continue
      }
      const entry = touch(envelope.tripId)
      if (envelope.type === 'trip_start') entry.hasStart = true
      if (envelope.type === 'trip_end') {
        entry.hasEnd = true
        entry.endedAt = envelope.createdAt
      }
    }

    // Trailing edge for the atlas (§9.7): trips get a trip_end bypass plus a
    // final-pass publish, but strays have no terminal event — once Kafka
    // commits the offsets a debounce-skipped touch would be gone for good.
    // The debounced branch below persists `pendingSince` instead; ANY later
    // invocation picks it up here and flushes once the window has elapsed.
    if (!touched.has(ATLAS_TOUCH_ID)) {
      const marker = await deps.markers.get(ATLAS_TOUCH_ID)
      if (marker?.pendingSince !== undefined) touch(ATLAS_TOUCH_ID)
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
        if (tripId === ATLAS_TOUCH_ID && marker.pendingSince === undefined) {
          // Defer, never drop: strays have no finalizer, so mark the touch
          // and let a later invocation regenerate on the trailing edge.
          await deps.markers.put(tripId, {
            ...marker,
            pendingSince: new Date(nowMs).toISOString(),
          })
        }
        log.info('debounced', {
          tripId,
          ageSec: (nowMs - lastMs) / 1000,
          debounceSec: deps.debounceSec,
        })
        continue
      }

      if (tripId === ATLAS_TOUCH_ID) {
        // The strays half of atlas/data.json — same idempotency layering as a
        // trip page: the debounce above absorbs redelivery bursts, the atlas
        // changed gate makes an identical regeneration a byte-level no-op.
        const result = await publishAtlasStrays({
          strays: deps.strays,
          loadZones: deps.publish.loadZones,
          assets: deps.publish.assets,
          writer: deps.publish.writer,
          log,
        })
        // The full-item put deliberately drops pendingSince — the flush
        // happened, so the trailing-edge flag is spent.
        await deps.markers.put(tripId, {
          lastPublishedAt: new Date(nowMs).toISOString(),
        })
        log.info('atlas strays regenerated', result)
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
