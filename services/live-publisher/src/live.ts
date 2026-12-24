import {
  batchFields,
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
  tripPathFor,
  type BuildOptions,
  type PublishPorts,
  type SnapshotStay,
  type StraySource,
  type TripSource,
} from '@wos/publisher'
import { isLiveStatsRecord, liveStatsRecordSchema, newestStats, type LiveStatsRecord } from './stats.js'
import {
  ATLAS_MARKER,
  type MarkerKey,
  type MarkerStore,
  type PublishMarker,
  type PublishedState,
} from './markers.js'

const defaultLog = createLogger('live-publisher')

/** The §16.7 #2 kill-switch lever: raise 45 s → 300 s to cut regeneration cost. */
export const DEFAULT_DEBOUNCE_SEC = 45

/** Only whitelisted types can change the atlas — others never schedule work. */
const PUBLISHED_TYPE_SET = new Set<string>(PUBLISHED_EVENT_TYPES)

/**
 * A tick: the input of the schedule's rule, and of a tick run by hand with
 * `aws lambda invoke --payload '{"wos":"flush-pending"}'`.
 */
export const FLUSH_PENDING_EVENT = { wos: 'flush-pending' } as const

/** The part of the Lambda context the handler reads. */
export interface InvocationContext {
  getRemainingTimeInMillis(): number
}

/** The shortest and the longest wait before a tick attempts a claimed page again. */
const MIN_RETRY_MS = 60_000
const MAX_RETRY_MS = 6 * 60 * 60_000

type KafkaBatch = Parameters<typeof decodeKafkaEvent>[0]

const isFlushTick = (event: unknown): boolean =>
  typeof event === 'object' &&
  event !== null &&
  (event as { wos?: unknown }).wos === FLUSH_PENDING_EVENT.wos

const isKafkaBatch = (event: unknown): event is KafkaBatch => {
  if (typeof event !== 'object' || event === null) return false
  const { records } = event as { records?: unknown }
  return typeof records === 'object' && records !== null && !Array.isArray(records)
}

/** What an unknown event looks like, without its values. */
const shapeOf = (event: unknown): string => {
  if (event === null) return 'null'
  if (typeof event !== 'object') return typeof event
  return `keys: ${Object.keys(event).slice(0, 10).join(', ') || 'none'}`
}

export function debounceSecFromEnv(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.WOS_DEBOUNCE_SEC
  if (raw === undefined) return DEFAULT_DEBOUNCE_SEC
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_DEBOUNCE_SEC
}

/** Where a rebuild reads the events of a trip page and of the homepage. */
interface EventSources {
  source: TripSource
  strays: StraySource
}

export interface LivePublisherDeps {
  /** the same ports the final-pass publisher uses — one core, two cadences */
  publish: PublishPorts
  /** untripped events for the atlas strays (graph primary, archive fallback) */
  strays: StraySource
  /**
   * The sources for the next flush of a page that was built from the archive
   * because the graph did not answer. They compare the graph with the archive
   * (publisher/src/compare.ts). Absent when only one of the two is configured.
   */
  afterOutage?: EventSources
  markers: MarkerStore
  /**
   * Drop a deleted event's files (photos, voice notes, videos), or a deleted
   * trip's files, from the CDN, which caches them for a year. The same
   * reference must not start a second invalidation.
   */
  invalidate: (path: string, reference: string) => Promise<void>
  debounceSec: number
  now?: () => Date
  log?: Logger
  /**
   * Whether the trip's `trip_start` is stored in the ledger, read before a
   * trip's first page only. That `trip_start` can hold the trip (PRD §9.3),
   * so no page is built before it. Absent, every trip counts as started.
   */
  tripStarted?: (tripId: string) => Promise<boolean>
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
  /** a trip_delete is in this batch */
  tripDeleted: boolean
}

interface Rebuild {
  trigger: 'kafka' | 'schedule'
  /** the marker the rebuild started from, with the `rev` of the claim if there is one */
  marker: PublishMarker
  /** start of the rebuild, which becomes `lastPublishedAt` */
  nowMs: number
  /** end of the claim, for the rebuild of a pending page (`flush`) */
  retryAt?: string
  /** the function's timeout, in ms */
  timeoutMs: number
  /** deleted events whose files leave the CDN */
  deleted?: string[]
}

interface TripRebuild extends Rebuild {
  endedAt?: string
  /** the newest statistics known */
  stats?: LiveStatsRecord
  /** true when `stats` arrived with this batch, so the marker does not hold them yet */
  statsAreNew?: boolean
  stays?: SnapshotStay[]
  /** the whole trip leaves the CDN */
  tripDeleted?: boolean
}

const iso = (ms: number): string => new Date(ms).toISOString()

/**
 * The live path (PRD §9.3). The function has two triggers:
 * - Kafka batches from `wos.graphed.v1` (group `wos-live-publisher-graphed`),
 *   where the graph-writer forwards each `wos.events.v1` and `wos.derived.v1`
 *   record unchanged once it is in the graph. Two kinds come sooner: a
 *   trip_delete, before its batch is written, and the edits and deletes of a
 *   batch whose write failed. The publisher core reads both from the ledger,
 *   so a page built from the graph has the records that triggered it.
 * - A tick of the one-minute schedule, `FLUSH_PENDING_EVENT`.
 *
 * Per batch, each trip touched gets `data.json` and `live.json` rebuilt
 * through the publisher core, zone scrub included. Untripped envelopes of
 * whitelisted types rebuild the strays half of the homepage atlas (§9.7) the
 * same way; its marker is the ledger row `ATLAS/PUBLISH`.
 *
 * Debounce: a batch that arrives within `debounceSec` of the page's last
 * rebuild is skipped, and the skip is recorded on the page's marker as
 * `pendingSince`. A tick flushes every pending page, which rebuilds it once
 * its window has passed. A batch that brought nothing for the homepage flushes
 * the homepage at its end. These bypass the debounce:
 * - trip_start and trip_end; trip_end rebuilds with status `archived`.
 * - event_edit and event_delete, for trips and strays: removed content
 *   leaves the page at once, also while the graph is unreachable. After the
 *   rebuild of a delete, one wildcard invalidation, `delete-<eventId>`,
 *   drops the event's files from the CDN.
 * - a stay, which is added to the page directly; the last one of a trip
 *   arrives seconds after trip_end.
 * - trip_delete. It can arrive while the trip is still in the graph, or
 *   while the graph is unreachable. The trip's tombstone is in the ledger and
 *   withholds it as `deleted`, so `publishTrip` takes the page down without
 *   reading the graph; then one wildcard invalidation,
 *   `trip-delete-<tripId>`, drops the trip's files from the CDN.
 *
 * Held, hidden and deleted trips: a trip that started with "Publish while
 * live" off is held until trip_end stores `endedAt` (§9.3), a trip the owner
 * unpublished is hidden, and a trip removed by trip_delete is deleted. The
 * publisher core reports each as withheld and writes nothing; the trip still
 * gets its marker, so its events debounce as usual. A trip with no page yet
 * waits for its trip_start, because that event can hold it: until
 * `tripStarted` reports it stored, the trip's batches are skipped and logged
 * as `waiting for trip_start`. A batch with a trip_delete never waits, since
 * the final pass can have built a page the live path has no marker for.
 *
 * Two rebuilds of one page can overlap: a tick and a batch, or batches from
 * different partitions that both rewrite the strays. The one that loaded its
 * data first can write its page last. A rebuild therefore records its page as
 * current only if the marker's `rev` is unchanged since it read the marker.
 * A lost write leaves the page pending for a later tick.
 *
 * When the graph does not answer, the publisher core builds a page from the
 * S3 archive, which can lack events that the graph has. The marker then
 * records the page as built, so that events debounce as usual, and as
 * pending, so that a tick builds it again. Where the archive is the only
 * source, its pages are current.
 *
 * The graph-writer gives a batch up after about ten minutes of retries, so
 * after a longer outage the graph lacks events until `just replay` has run.
 * `fromArchive` on the marker makes the next flush compare the two sources.
 * The page comes from the graph if that has every event of the archive, and
 * otherwise from the archive. It is current then, unless the archive lacks
 * events of the graph as well. A batch with events for the page reads the
 * graph alone once that answers, so its page lacks the given-up events until
 * the replay.
 *
 * A flush claims the page before it rebuilds it. The claim sets `retryAt`, and
 * other flushes leave the page alone until then. A rebuild that makes the page
 * current ends the claim, and so does a flush that loses its marker write. The
 * claim stays after a rebuild that throws, which is logged as `flush failed`,
 * and after one that finds the graph silent, so the attempts at such a page
 * grow apart, up to six hours. A batch with events for the page rebuilds it
 * whatever `retryAt` says. The page can lack the events of a batch that the
 * debounce skipped or that lost its marker write, so both bring the next
 * attempt forward. The skip ends the claim, whose flush has finished. The lost
 * write shortens it to the function's timeout, in which a flush that is still
 * at work ends.
 *
 * Idempotency (§5.5): a rebuild overwrites the same keys from the source of
 * truth. A redelivered batch lands inside the window and is skipped, which
 * costs one identical rebuild on a tick, or rewrites identical content. A
 * tick delivered twice finds the page rebuilt or claimed the second time.
 */
export function createLivePublisherHandler(deps: LivePublisherDeps) {
  const log = deps.log ?? defaultLog
  const now = deps.now ?? (() => new Date())
  const invalidateAssets = async (pageDir: string, eventIds: string[]): Promise<void> => {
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

  /** How log lines name a page. */
  const nameOf = (key: MarkerKey) => ('tripId' in key ? { tripId: key.tripId } : { page: 'atlas' })

  /** The flush of a page that was built from the archive compares the graph with the archive. */
  const sourcesOf = ({ retryAt, marker }: Rebuild): EventSources =>
    retryAt !== undefined && marker.fromArchive && deps.afterOutage
      ? deps.afterOutage
      : { source: deps.publish.source, strays: deps.strays }

  /**
   * Writes the marker of a page that was rebuilt. With `fromFallback` the page
   * stays pending, and `pendingSince` keeps its first value. A flush keeps its
   * claim on the page. The rebuild for the events of a batch leaves none: the
   * graph has usually stored them a moment ago, so the next tick asks it again.
   *
   * Returns `false` when the marker changed during the rebuild, and leaves the
   * page pending. A flush then gives up its claim. Any other rebuild shortens
   * the claim of a flush to the function's timeout.
   */
  const recordRebuild = async (
    key: MarkerKey,
    job: Rebuild,
    built: Omit<PublishedState, 'lastPublishedAt'>,
    fromFallback: boolean,
  ): Promise<boolean> => {
    const { marker, retryAt } = job
    const at = iso(job.nowMs)
    const page = { ...nameOf(key), trigger: job.trigger }
    const state = { ...built, lastPublishedAt: at }
    const mark = { pendingSince: marker.pendingSince ?? at, retryAt }
    const stored = await deps.markers.putIfUnchanged(
      key,
      state,
      marker.rev ?? 0,
      fromFallback ? { ...mark, fromArchive: true } : undefined,
    )
    if (!stored) {
      await deps.markers.markPending(key, at, {
        endedAt: built.endedAt,
        fromArchive: fromFallback,
        releaseClaim: retryAt !== undefined,
      })
      // A claim still on the row is another flush's, for up to six hours. That
      // flush may have finished or failed, or be at work until its timeout.
      const row = await deps.markers.get(key)
      const until = now().getTime() + job.timeoutMs
      if (row?.retryAt !== undefined && Date.parse(row.retryAt) > until) {
        await deps.markers.claimFlush(key, iso(until), row.rev ?? 0)
      }
      log.info('rebuild left pending', page)
    }
    if (fromFallback) {
      log.info('built from the archive, will be built again', { ...page, ...(stored ? mark : {}) })
    }
    return stored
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
    const { source } = sourcesOf(job)
    const result = await publishTrip(tripId, { ...deps.publish, source }, opts)
    await invalidateAssets(tripAssetDir(tripId), job.deleted ?? [])
    if (job.tripDeleted) await deps.invalidate(`/${tripPathFor(tripId)}*`, `trip-delete-${tripId}`)

    // A hidden trip gets its marker too. Capture continues while a trip is
    // hidden, and the fresh marker keeps a burst of events from repeating the
    // takedown sweep.
    const page = result.status === 'hidden' ? undefined : result
    const end = endedAt ?? page?.endedAt
    const stored = await recordRebuild(
      { tripId },
      job,
      {
        ...(page ? { headEventId: page.headEventId } : {}),
        ...(end ? { endedAt: end } : {}),
        ...(stats ? { stats } : {}),
      },
      page?.fromFallback ?? false,
    )
    if (!stored && stats && job.statsAreNew) await deps.markers.mergeStats(tripId, stats)

    if (result.status === 'hidden') {
      log.info(`${result.reason} — takedown enforced, no page regenerated`, {
        tripId,
        trigger: job.trigger,
        reason: result.reason,
        deletedObjects: result.deletedObjects,
      })
      return
    }
    log.info('regenerated', {
      tripId,
      trigger: job.trigger,
      status: result.status,
      headEventId: result.headEventId,
      events: result.events,
      routePoints: result.routePoints,
    })
  }

  const rebuildStrays = async (job: Rebuild): Promise<void> => {
    const { fromFallback, ...result } = await publishAtlasStrays({
      strays: sourcesOf(job).strays,
      loadZones: deps.publish.loadZones,
      assets: deps.publish.assets,
      writer: deps.publish.writer,
      loadRevisions: deps.publish.loadRevisions,
      log,
    })
    await invalidateAssets(ATLAS_ASSET_DIR, job.deleted ?? [])
    await recordRebuild(ATLAS_MARKER, job, {}, fromFallback)
    log.info('atlas strays regenerated', { trigger: job.trigger, ...result })
  }

  /** Rebuilds a page that is pending, once its debounce window has passed and no claim is in force. */
  const flush = async (
    key: MarkerKey,
    { trigger, timeoutMs }: Pick<Rebuild, 'trigger' | 'timeoutMs'>,
  ): Promise<void> => {
    const marker = await deps.markers.get(key)
    const nowMs = now().getTime()
    if (marker?.pendingSince === undefined) return
    if (ageInsideWindow(marker, nowMs) !== undefined) return
    if (marker.retryAt !== undefined && Date.parse(marker.retryAt) > nowMs) return

    // The claim lasts as long as the page has been pending, within the two
    // bounds, so the wait doubles with each attempt that leaves the page
    // pending. It also lasts for the function's timeout, so the next tick
    // leaves a rebuild in progress alone. A `pendingSince` that is not a time,
    // which only a hand edit of the row can write, counts as now.
    const since = Date.parse(marker.pendingSince)
    const pendingMs = Number.isNaN(since) ? 0 : nowMs - since
    const waitMs = Math.max(Math.min(Math.max(pendingMs, MIN_RETRY_MS), MAX_RETRY_MS), timeoutMs)
    const retryAt = iso(nowMs + waitMs)
    const rev = await deps.markers.claimFlush(key, retryAt, marker.rev ?? 0)
    if (rev === false) return // another writer changed the row first

    const { endedAt, stats } = marker
    const job: Rebuild = { trigger, marker: { ...marker, rev }, nowMs, retryAt, timeoutMs }
    try {
      if ('tripId' in key) await rebuildTrip(key.tripId, { ...job, endedAt, stats })
      else await rebuildStrays(job)
    } catch (err) {
      // The row keeps its claim: the next attempt comes after `retryAt`.
      log.error('flush failed', { ...nameOf(key), retryAt, err })
    }
  }

  return async (event: unknown, context?: InvocationContext): Promise<void> => {
    const timeoutMs = context?.getRemainingTimeInMillis() ?? 0
    if (isFlushTick(event)) {
      // With nothing pending a tick is this one index query. The index can
      // trail the table, so `flush` reads each row.
      for (const key of await deps.markers.listPending()) await flush(key, { trigger: 'schedule', timeoutMs })
      return
    }
    if (!isKafkaBatch(event)) {
      throw new Error(`neither a Kafka batch nor a flush tick (${shapeOf(event)})`)
    }
    const records = decodeKafkaEvent(event)
    log.info('batch', batchFields(records))
    const touched = new Map<string, TouchedTrip>()
    const atlas = { touched: false, revised: false, deleted: [] as string[] }
    const touch = (tripId: string): TouchedTrip => {
      let entry = touched.get(tripId)
      if (!entry) {
        entry = { hasStart: false, hasEnd: false, stays: [], revised: false, deleted: [], tripDeleted: false }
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
      if (envelope.type === 'trip_delete') entry.tripDeleted = true
    }

    for (const [tripId, entry] of touched) {
      const marker = (await deps.markers.get({ tripId })) ?? {}
      // No first page before trip_start is stored, because it can hold the
      // trip. Its batch bypasses the debounce and builds that page instead.
      // A trip_delete builds no page and can find one the final pass built.
      if (
        marker.lastPublishedAt === undefined &&
        !entry.hasStart &&
        !entry.tripDeleted &&
        deps.tripStarted &&
        !(await deps.tripStarted(tripId))
      ) {
        log.info('waiting for trip_start', { tripId })
        continue
      }
      const stats = newestStats(marker.stats, entry.stats)
      const bypass =
        entry.hasStart || entry.hasEnd || entry.revised || entry.stays.length > 0 || entry.tripDeleted
      const nowMs = now().getTime()
      const ageSec = ageInsideWindow(marker, nowMs)

      if (!bypass && ageSec !== undefined) {
        // Lambda commits the batch's offsets when this returns, so the mark
        // is the only record that the page is behind. The statistics go to
        // the marker now and reach the page with the next rebuild. A tick
        // that has just built the page from the archive can hold a claim on
        // it for hours. The claim goes, so that the next tick rebuilds the
        // page.
        if (entry.stats && stats) await deps.markers.mergeStats(tripId, stats)
        await deps.markers.markPending({ tripId }, iso(nowMs), { releaseClaim: true })
        log.info('debounced', { tripId, ageSec, debounceSec: deps.debounceSec })
        continue
      }

      await rebuildTrip(tripId, {
        trigger: 'kafka',
        marker,
        nowMs,
        timeoutMs,
        endedAt: entry.endedAt ?? marker.endedAt,
        stats,
        statsAreNew: entry.stats !== undefined,
        stays: entry.stays,
        deleted: entry.deleted,
        tripDeleted: entry.tripDeleted,
      })
    }

    // The strays half of atlas/data.json (§9.7).
    if (!atlas.touched && !atlas.revised) {
      await flush(ATLAS_MARKER, { trigger: 'kafka', timeoutMs })
      return
    }
    const marker = (await deps.markers.get(ATLAS_MARKER)) ?? {}
    const nowMs = now().getTime()
    const ageSec = ageInsideWindow(marker, nowMs)
    if (!atlas.revised && ageSec !== undefined) {
      // Marked on every deferred stray, also while the homepage is already
      // pending: the raised `rev` tells a rebuild that is loading its data
      // right now that it may have missed this stray. A claim on the row is
      // that of a flush that has finished, and it can have hours left. It is
      // released, so that the next tick rebuilds the homepage.
      await deps.markers.markPending(ATLAS_MARKER, iso(nowMs), { releaseClaim: true })
      log.info('atlas debounced', { ageSec, debounceSec: deps.debounceSec })
      return
    }
    await rebuildStrays({ trigger: 'kafka', marker, nowMs, timeoutMs, deleted: atlas.deleted })
  }
}
