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
import { ATLAS_MARKER, type MarkerStore, type PublishMarker } from './markers.js'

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

interface Rebuild {
  /** `rev` of the marker the rebuild started from */
  rev: number
  /** start of the rebuild, which becomes `lastPublishedAt` */
  nowMs: number
  /** deleted events whose photos leave the CDN */
  deleted?: string[]
}

interface TripRebuild extends Rebuild {
  endedAt?: string
  /** the newest statistics known */
  stats?: LiveStatsRecord
  /** true when `stats` arrived with this batch, so the marker does not hold them yet */
  statsAreNew?: boolean
  stays?: SnapshotStay[]
}

const iso = (ms: number): string => new Date(ms).toISOString()

/**
 * The live path (PRD §9.3): one consumer function (group
 * `wos-live-publisher-graphed`) on `wos.graphed.v1`, where the graph-writer
 * forwards each `wos.events.v1` and `wos.derived.v1` record unchanged once it
 * is in the graph. A page therefore never renders without the events that
 * triggered it.
 *
 * Per batch, each trip touched gets `data.json` and `live.json` rebuilt
 * through the publisher core, zone scrub included. Untripped envelopes of
 * whitelisted types rebuild the strays half of the homepage atlas (§9.7) the
 * same way; its marker is the ledger row `ATLAS/PUBLISH`.
 *
 * Debounce: a batch that arrives within `debounceSec` of the page's last
 * rebuild is skipped, and the skip is recorded on the page's marker as
 * `pendingSince`. A batch flushes a pending homepage at its end once the
 * window has passed. These bypass the debounce:
 * - trip_start and trip_end; trip_end rebuilds with status `archived`.
 * - event_edit and event_delete, for trips and strays: removed content
 *   leaves the page at once.
 * - a stay, which is added to the page directly; the last one of a trip
 *   arrives seconds after trip_end.
 *
 * Two rebuilds of one page can overlap: batches from different partitions
 * both rewrite the strays. A rebuild therefore records its page as current
 * only if the marker's `rev` is unchanged since it read the marker. A lost
 * write leaves the page pending.
 *
 * Idempotency (§5.5): a rebuild overwrites the same keys from the source of
 * truth. A redelivered batch lands inside the window and is skipped, or
 * rewrites identical content.
 */
export function createLivePublisherHandler(deps: LivePublisherDeps) {
  const log = deps.log ?? defaultLog
  const now = deps.now ?? (() => new Date())
  const invalidatePhotos = async (pageDir: string, eventIds: string[]): Promise<void> => {
    for (const id of new Set(eventIds)) {
      await deps.invalidate(`/${pageDir}/assets/${id}*`, `delete-${id}`)
    }
  }

  /** Seconds since the page's last rebuild, when that is inside the debounce window. */
  const ageInsideWindow = (marker: PublishMarker, nowMs: number): number | undefined => {
    if (marker.lastPublishedAt === undefined) return undefined
    const ageMs = nowMs - Date.parse(marker.lastPublishedAt)
    return ageMs < deps.debounceSec * 1000 ? ageMs / 1000 : undefined
  }

  const rebuildTrip = async (tripId: string, job: TripRebuild): Promise<void> => {
    const { endedAt, stats } = job
    const opts: BuildOptions = {
      ...(endedAt ? { statusOverride: 'archived' as const, endedAtOverride: endedAt } : {}),
      newStays: job.stays ?? [],
      ...(stats
        ? {
            liveStats: {
              ...(stats.km !== undefined ? { km: stats.km } : {}),
              ...(stats.events !== undefined ? { events: stats.events } : {}),
              ...(stats.paceMinPerKm !== undefined ? { paceMinPerKm: stats.paceMinPerKm } : {}),
            },
          }
        : {}),
    }
    const result = await publishTrip(tripId, deps.publish, opts)
    await invalidatePhotos(tripAssetDir(tripId), job.deleted ?? [])

    // A hidden trip gets its marker too. Capture continues while a trip is
    // hidden, and the fresh marker keeps a burst of events from repeating the
    // takedown sweep.
    const at = iso(job.nowMs)
    const stored = await deps.markers.putIfUnchanged(
      { tripId },
      {
        lastPublishedAt: at,
        ...(result.status === 'hidden' ? {} : { headEventId: result.headEventId }),
        ...(endedAt ? { endedAt } : {}),
        ...(stats ? { stats } : {}),
      },
      job.rev,
    )
    if (!stored) {
      await deps.markers.markPending({ tripId }, at, endedAt ? { endedAt } : undefined)
      if (stats && job.statsAreNew) await deps.markers.mergeStats(tripId, stats)
      log.info('rebuild left pending', { tripId })
    }

    if (result.status === 'hidden') {
      log.info('hidden — takedown enforced, no page regenerated', {
        tripId,
        deletedObjects: result.deletedObjects,
      })
      return
    }
    log.info('regenerated', {
      tripId,
      status: result.status,
      headEventId: result.headEventId,
      events: result.events,
      routePoints: result.routePoints,
    })
  }

  const rebuildStrays = async (job: Rebuild): Promise<void> => {
    const result = await publishAtlasStrays({
      strays: deps.strays,
      loadZones: deps.publish.loadZones,
      assets: deps.publish.assets,
      writer: deps.publish.writer,
      loadRevisions: deps.publish.loadRevisions,
      log,
    })
    await invalidatePhotos(ATLAS_ASSET_DIR, job.deleted ?? [])
    const at = iso(job.nowMs)
    if (!(await deps.markers.putIfUnchanged(ATLAS_MARKER, { lastPublishedAt: at }, job.rev))) {
      await deps.markers.markPending(ATLAS_MARKER, at)
      log.info('rebuild left pending', { page: 'atlas' })
    }
    log.info('atlas strays regenerated', result)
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
      const stats = newestStats(marker.stats, entry.stats)
      const bypass = entry.hasStart || entry.hasEnd || entry.revised || entry.stays.length > 0
      const nowMs = now().getTime()
      const ageSec = ageInsideWindow(marker, nowMs)

      if (!bypass && ageSec !== undefined) {
        // Lambda commits the batch's offsets when this returns, so the mark
        // is the only record that the page is behind. The statistics go to
        // the marker now and reach the page with the next rebuild.
        if (entry.stats && stats) await deps.markers.mergeStats(tripId, stats)
        await deps.markers.markPending({ tripId }, iso(nowMs))
        log.info('debounced', { tripId, ageSec, debounceSec: deps.debounceSec })
        continue
      }

      await rebuildTrip(tripId, {
        rev: marker.rev ?? 0,
        nowMs,
        endedAt: entry.endedAt ?? marker.endedAt,
        stats,
        statsAreNew: entry.stats !== undefined,
        stays: entry.stays,
        deleted: entry.deleted,
      })
    }

    // The strays half of atlas/data.json (§9.7). A batch that brought no
    // stray still flushes a pending homepage once the window has passed.
    const atlasMarker = (await deps.markers.get(ATLAS_MARKER)) ?? {}
    if (atlas.touched || atlas.revised || atlasMarker.pendingSince !== undefined) {
      const nowMs = now().getTime()
      const ageSec = ageInsideWindow(atlasMarker, nowMs)
      if (!atlas.revised && ageSec !== undefined) {
        // Marked on every deferred stray, also while the homepage is already
        // pending: the raised `rev` tells a rebuild that is loading its data
        // right now that it may have missed this stray.
        if (atlas.touched) await deps.markers.markPending(ATLAS_MARKER, iso(nowMs))
        log.info('atlas debounced', { ageSec, debounceSec: deps.debounceSec })
      } else {
        await rebuildStrays({ rev: atlasMarker.rev ?? 0, nowMs, deleted: atlas.deleted })
      }
    }
  }
}
