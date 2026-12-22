import {
  createLogger,
  decodeKafkaEvent,
  envelopeSchema,
  revisionOf,
  type Logger,
} from '@wos/shared'
import {
  ATLAS_ASSET_DIR,
  PUBLISHED_EVENT_TYPES,
  publishAtlasStrays,
  publishTrip,
  stayOf,
  tripAssetDir,
  type BuildOptions,
  type PublishPorts,
  type SnapshotStay,
  type StraySource,
} from '@wos/publisher'
import { isLiveStatsRecord, liveStatsRecordSchema, newestStats, type LiveStatsRecord } from './stats.js'
import { ATLAS_MARKER, type MarkerStore } from './markers.js'

const defaultLog = createLogger('live-publisher')

/** The §16.7 #2 kill-switch lever: raise 45 s → 300 s to cut regeneration cost. */
export const DEFAULT_DEBOUNCE_SEC = 45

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
  /**
   * Drop a deleted event's photos from the CDN, which caches them for a year.
   * The same reference must not start a second invalidation.
   */
  invalidate: (path: string, reference: string) => Promise<void>
  debounceSec: number
  now?: () => Date
  log?: Logger
}

interface TouchedTrip {
  hasStart: boolean
  hasEnd: boolean
  endedAt?: string
  stats?: LiveStatsRecord
  stays: SnapshotStay[]
  revised: boolean
  /** targets of the event_delete records in this batch */
  deleted: string[]
}

/**
 * The live path (PRD §9.3): one consumer function (group
 * `wos-live-publisher-graphed`) on `wos.graphed.v1`, where the graph-writer
 * forwards each `wos.events.v1` and `wos.derived.v1` record unchanged once it
 * is in the graph. A page therefore never renders without the events that
 * triggered it. Per batch: for each trip touched,
 * regenerate `data.json` + `live.json` through the publisher core (zone scrub
 * included), debounced via a persisted `lastPublishedAt` marker —
 * trip_start/trip_end bypass the debounce, and trip_end regenerates with
 * status `archived`. Untripped
 * envelopes of whitelisted types schedule the same debounced regeneration for
 * the atlas strays (§9.7), tracked apart from the trips (its marker rides its
 * own ledger row, `pk=ATLAS, sk=PUBLISH` — see markers.ts — so no tripId can
 * ever collide with it) and with one difference: strays have no
 * trip_end-style finalizer, so their debounce defers instead of skipping (a
 * `pendingSince` flag on the atlas marker, flushed by the next invocation
 * past the window).
 *
 * event_edit and event_delete bypass the debounce for trips and atlas alike:
 * no later event may follow them, and removed content must leave the page at
 * once. A stay does too, and is added to the page directly: the last one of a
 * trip arrives seconds after trip_end.
 *
 * Idempotency (§5.5): regeneration is a pure overwrite of the same keys from
 * the source of truth, so duplicate delivery is a no-op — a redelivered batch
 * either lands inside the debounce window (skipped) or rewrites identical
 * content.
 */
export function createLivePublisherHandler(deps: LivePublisherDeps) {
  const log = deps.log ?? defaultLog
  const now = deps.now ?? (() => new Date())
  const invalidatePhotos = async (pageDir: string, eventIds: string[]): Promise<void> => {
    for (const id of new Set(eventIds)) {
      await deps.invalidate(`/${pageDir}/assets/${id}*`, `delete-${id}`)
    }
  }

  return async (event: unknown): Promise<void> => {
    const records = decodeKafkaEvent(event as Parameters<typeof decodeKafkaEvent>[0])
    const touched = new Map<string, TouchedTrip>()
    const atlas = { touched: false, revised: false, deleted: [] as string[] }
    const touch = (tripId: string): TouchedTrip => {
      let entry = touched.get(tripId)
      if (!entry) {
        entry = { hasStart: false, hasEnd: false, stays: [], revised: false, deleted: [] }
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
      const revision = revisionOf(envelope)
      if (revision) {
        const entry = envelope.tripId === null ? atlas : touch(envelope.tripId)
        entry.revised = true
        if (revision.kind === 'delete') entry.deleted.push(revision.targetEventId)
        continue
      }
      if (envelope.tripId === null) {
        // Untripped strays publish onto the homepage atlas (§9.7): schedule a
        // debounced regeneration of the strays half. Non-whitelisted types
        // can never change the atlas, so they schedule nothing.
        if (PUBLISHED_TYPE_SET.has(envelope.type)) atlas.touched = true
        continue
      }
      const entry = touch(envelope.tripId)
      if (envelope.type === 'trip_start') entry.hasStart = true
      if (envelope.type === 'trip_end') {
        entry.hasEnd = true
        entry.endedAt = envelope.createdAt
      }
      if (envelope.type === 'stay') {
        const stay = stayOf(envelope)
        if (stay) entry.stays.push(stay)
      }
    }

    for (const [tripId, entry] of touched) {
      const marker = (await deps.markers.get({ tripId })) ?? {}
      const mergedStats = newestStats(marker.stats, entry.stats)
      const endedAt = entry.endedAt ?? marker.endedAt
      const bypass = entry.hasStart || entry.hasEnd || entry.revised || entry.stays.length > 0
      const nowMs = now().getTime()
      const lastMs =
        marker.lastPublishedAt !== undefined ? Date.parse(marker.lastPublishedAt) : undefined

      if (!bypass && lastMs !== undefined && nowMs - lastMs < deps.debounceSec * 1000) {
        // Debounced — but never lose the freshest Flink stats. mergeStats is
        // race-safe against a concurrent invocation on another partition.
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
        ...(endedAt ? { statusOverride: 'archived' as const, endedAtOverride: endedAt } : {}),
        newStays: entry.stays,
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
      await invalidatePhotos(tripAssetDir(tripId), entry.deleted)
      if (result.status === 'hidden') {
        // Takedown overlay (UNPUBLISH plan): the core already deleted any
        // residual trips/<id>/* objects and wrote nothing. Capture continues
        // while hidden — DELETE is a web-visibility verb, not a trip-lifecycle
        // verb — so keep the debounce marker fresh to avoid re-running the
        // sweep on every live event burst.
        await deps.markers.put({ tripId }, {
          lastPublishedAt: new Date(nowMs).toISOString(),
          ...(endedAt ? { endedAt } : {}),
          ...(mergedStats ? { stats: mergedStats } : {}),
        })
        log.info('hidden — takedown enforced, no page regenerated', {
          tripId,
          deletedObjects: result.deletedObjects,
        })
        continue
      }
      await deps.markers.put({ tripId }, {
        lastPublishedAt: new Date(nowMs).toISOString(),
        headEventId: result.headEventId,
        ...(endedAt ? { endedAt } : {}),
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

    // The strays half of atlas/data.json (§9.7) — handled apart from the trip
    // loop on its own ledger marker (pk=ATLAS/PUBLISH): the atlas is not a
    // trip, so no tripId can be misrouted here or shadow its debounce state.
    // Trailing edge: trips get a trip_end bypass plus a final-pass publish,
    // but strays have no terminal event — once Kafka commits the offsets a
    // debounce-skipped touch would be gone for good. The debounced branch
    // persists `pendingSince` instead (defer, never drop), and EVERY
    // invocation — any topic, any records — flushes it once the window has
    // elapsed.
    const atlasMarker = (await deps.markers.get(ATLAS_MARKER)) ?? {}
    const pending = atlasMarker.pendingSince !== undefined
    if (atlas.touched || atlas.revised || pending) {
      const nowMs = now().getTime()
      const lastMs =
        atlasMarker.lastPublishedAt !== undefined
          ? Date.parse(atlasMarker.lastPublishedAt)
          : undefined
      if (!atlas.revised && lastMs !== undefined && nowMs - lastMs < deps.debounceSec * 1000) {
        if (!pending) {
          await deps.markers.put(ATLAS_MARKER, {
            ...atlasMarker,
            pendingSince: new Date(nowMs).toISOString(),
          })
        }
        log.info('atlas debounced', {
          ageSec: (nowMs - lastMs) / 1000,
          debounceSec: deps.debounceSec,
        })
      } else {
        // Same idempotency layering as a trip page: the debounce absorbs
        // redelivery bursts, the atlas changed gate makes an identical
        // regeneration a byte-level no-op.
        const result = await publishAtlasStrays({
          strays: deps.strays,
          loadZones: deps.publish.loadZones,
          assets: deps.publish.assets,
          writer: deps.publish.writer,
          loadRevisions: deps.publish.loadRevisions,
          log,
        })
        await invalidatePhotos(ATLAS_ASSET_DIR, atlas.deleted)
        // The full-item put deliberately drops pendingSince — the flush
        // happened, so the trailing-edge flag is spent.
        await deps.markers.put(ATLAS_MARKER, { lastPublishedAt: new Date(nowMs).toISOString() })
        log.info('atlas strays regenerated', result)
      }
    }
  }
}
