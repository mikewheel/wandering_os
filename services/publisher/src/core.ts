import { localDayOf, type Logger, type PrivacyZone } from '@wos/shared'
import type {
  DataJson,
  LiveJson,
  PublishedAsset,
  PublishedEvent,
  PublishedStats,
} from './schema.js'
import { decimate, round6 } from './route.js'
import { scrubEventCoords, scrubTrackPoints } from './scrub.js'
import {
  TRIPS_INDEX_CACHE,
  TRIPS_INDEX_KEY,
  removeFromTripsIndex,
  upsertTripsIndex,
} from './tripsIndex.js'
import type { AssetStore } from './assets.js'
import type { SnapshotEvent, TripSnapshot, TripSource } from './source.js'

/** Where a trip publishes inside the web bucket. */
export const dataKeyFor = (tripId: string): string => `trips/${tripId}/data.json`
export const liveKeyFor = (tripId: string): string => `trips/${tripId}/live.json`
export const tripPathFor = (tripId: string): string => `trips/${tripId}/`

/** CloudFront TTLs (PRD §9.3) restated at the object layer. */
export const DATA_JSON_CACHE = 'public, max-age=30'
export const LIVE_JSON_CACHE = 'no-cache'

/** Partial stats merged into live.json from the latest `live_stats.v1` (§9.3/§11.1). */
export interface LiveStatsInput {
  km?: number
  events?: number
  paceMinPerKm?: number
}

export interface BuildOptions {
  /** trip_end seen on the bus before the graph caught up → force the final state */
  statusOverride?: 'live' | 'archived'
  endedAtOverride?: string
  liveStats?: LiveStatsInput
}

export interface PublishedTripFiles {
  data: DataJson
  live: LiveJson
}

/**
 * The pure center of both publishers (final pass §9.2 and live §9.3):
 * snapshot + zones → scrubbed, simplified, schema-exact data.json/live.json.
 * `publishAsset` is called for each photo that carries an original.
 */
export async function buildPublishedTrip(
  snapshot: TripSnapshot,
  zones: PrivacyZone[],
  publishAsset: (event: SnapshotEvent) => Promise<PublishedAsset | null>,
  opts: BuildOptions = {},
): Promise<PublishedTripFiles> {
  const status = opts.statusOverride ?? snapshot.status
  const endedAt =
    opts.endedAtOverride ?? (status === 'archived' ? snapshot.endedAt : null)

  // Scrub before simplifying: in-zone points must never influence the output.
  const scrubbedTrack = scrubTrackPoints(snapshot.track, zones, { collapseMaskRuns: true })
  const coordinates = decimate(scrubbedTrack).map(
    (fix) => [round6(fix.lon), round6(fix.lat)] as [number, number],
  )

  const stays = scrubTrackPoints(snapshot.stays, zones).map((stay) => ({
    coords: [round6(stay.lon), round6(stay.lat)] as [number, number],
    start: stay.start,
    end: stay.end,
    durationMin: stay.durationMin,
  }))

  const events: PublishedEvent[] = []
  for (const event of snapshot.events) {
    const coords = scrubEventCoords(event.lat, event.lon, zones)
    const asset =
      event.type === 'photo' && event.s3Key !== null ? await publishAsset(event) : null
    events.push({
      id: event.id,
      type: event.type,
      t: event.t,
      text: event.text,
      coords: coords ? [round6(coords.lon), round6(coords.lat)] : null,
      asset,
      replyTo: event.replyTo,
    })
  }
  if (events.length === 0) {
    throw new Error(`trip ${snapshot.tripId} has no publishable events`)
  }

  const tz = snapshot.tzOffsetMin
  const localDays = new Set<string>([
    ...snapshot.track.map((fix) => localDayOf(new Date(fix.t).toISOString(), tz)),
    ...events.map((event) => localDayOf(event.t, tz)),
  ])
  const stats: PublishedStats = {
    km: Math.round(snapshot.trackMeters / 100) / 10,
    days: localDays.size,
    events: snapshot.totalEvents,
  }

  const head = events.at(-1)!
  const lastTrackMs = snapshot.track.at(-1)?.t ?? 0
  const lastEventAt =
    lastTrackMs > Date.parse(head.t) ? new Date(lastTrackMs).toISOString() : head.t

  const data: DataJson = {
    trip: {
      id: snapshot.tripId,
      name: snapshot.name ?? snapshot.tripId,
      startedAt: snapshot.startedAt ?? events[0]!.t,
      endedAt: status === 'archived' ? endedAt : null,
      summary: snapshot.summary,
      status,
      stats,
    },
    route: { type: 'LineString', coordinates },
    stays,
    events,
  }

  const live: LiveJson = {
    status,
    lastEventAt,
    headEventId: head.id,
    stats: {
      ...stats,
      ...(opts.liveStats?.km !== undefined ? { km: opts.liveStats.km } : {}),
      ...(opts.liveStats?.events !== undefined ? { events: opts.liveStats.events } : {}),
      ...(opts.liveStats?.paceMinPerKm !== undefined
        ? { paceMinPerKm: opts.liveStats.paceMinPerKm }
        : {}),
    },
  }

  return { data, live }
}

// ---------------------------------------------------------------------------
// publishTrip — the orchestration both the CLI/λ (final pass) and the
// live-publisher share.
// ---------------------------------------------------------------------------

export interface WebWriter {
  putJson(key: string, body: unknown, cacheControl: string): Promise<void>
  /** parsed JSON at `key`, or null when absent/unreadable (see aws.ts) */
  getJson(key: string): Promise<unknown>
  /** delete every object under `prefix`; returns how many were removed */
  deletePrefix(prefix: string): Promise<number>
}

/** Ledger visibility overlay (UNPUBLISH plan): absent flag reads as visible. */
export type TripVisibility = 'visible' | 'hidden'

export interface PublishPorts {
  source: TripSource
  /** always the server-side zone copy (DDB) — scrubbing is retroactive (§4.6) */
  loadZones: () => Promise<PrivacyZone[]>
  assets: AssetStore
  writer: WebWriter
  /**
   * TRIP#<id>/STATE.visibility from the ledger — the takedown overlay. When
   * absent (older CLI environments without WOS_LEDGER_TABLE) every trip is
   * treated as visible; both λs and `just publish` wire it.
   */
  loadVisibility?: (tripId: string) => Promise<TripVisibility>
  log?: Logger
}

export interface PublishResult {
  tripId: string
  status: 'live' | 'archived'
  dataKey: string
  liveKey: string
  headEventId: string
  lastEventAt: string
  stats: PublishedStats
  routePoints: number
  events: number
  assetsPublished: number
}

/** The takedown outcome: nothing was written; residual objects were removed. */
export interface HiddenTripResult {
  tripId: string
  status: 'hidden'
  deletedObjects: number
  indexUpdated: boolean
}

export type PublishOutcome = PublishResult | HiddenTripResult

/**
 * Publish one trip (PRD §9.2): pull → scrub → simplify → re-encode assets →
 * overwrite `trips/<tripId>/{data,live}.json`. Idempotent by key overwrite —
 * re-publishing a trip replaces it.
 *
 * Visibility guard (UNPUBLISH plan step 3, the critical bit): the ledger
 * overlay is read FIRST — and re-read AFTER the slow build, right before the
 * first web write. A hidden trip produces ZERO web writes — instead any
 * residual `trips/<id>/*` objects are deleted and the trip leaves
 * trips/index.json, so a stray publish (CLI, replayed Kafka batch, manual λ
 * invoke) re-hides rather than re-exposes. The re-check closes the takedown
 * race: source load + sharp run minutes, and an unpublish landing inside that
 * window must not be overwritten by the publish that started before it (the
 * re-check runs after the asset writes, so the takedown branch also sweeps
 * photos published during the build). Duplicate delivery stays a no-op: the
 * residual delete finds nothing and the index `changed` gate skips the write.
 */
export async function publishTrip(
  tripId: string,
  ports: PublishPorts,
  opts: BuildOptions = {},
): Promise<PublishOutcome> {
  const takedown = async (): Promise<HiddenTripResult> => {
    const deletedObjects = await ports.writer.deletePrefix(tripPathFor(tripId))
    const { index, changed } = removeFromTripsIndex(
      await ports.writer.getJson(TRIPS_INDEX_KEY),
      tripId,
    )
    if (changed) await ports.writer.putJson(TRIPS_INDEX_KEY, index, TRIPS_INDEX_CACHE)
    ports.log?.info('hidden — takedown enforced instead of publish', {
      tripId,
      deletedObjects,
      indexUpdated: changed,
    })
    return { tripId, status: 'hidden', deletedObjects, indexUpdated: changed }
  }

  const visibility = (await ports.loadVisibility?.(tripId)) ?? 'visible'
  if (visibility === 'hidden') return takedown()

  const snapshot = await ports.source.load(tripId)
  const zones = await ports.loadZones()

  let assetsPublished = 0
  const { data, live } = await buildPublishedTrip(
    snapshot,
    zones,
    async (event) => {
      const asset = await ports.assets.publishPhoto(tripId, event.id, event.s3Key!)
      if (asset !== null) assetsPublished += 1
      return asset
    },
    opts,
  )

  // Re-check before writing: an unpublish issued during the minutes-long
  // build above must win — otherwise this publish would silently resurrect
  // the taken-down page (and a retried DELETE used to short-circuit, leaving
  // no API path to remove it again).
  if (((await ports.loadVisibility?.(tripId)) ?? 'visible') === 'hidden') return takedown()

  const dataKey = dataKeyFor(tripId)
  const liveKey = liveKeyFor(tripId)
  await ports.writer.putJson(dataKey, data, DATA_JSON_CACHE)
  await ports.writer.putJson(liveKey, live, LIVE_JSON_CACHE)

  // Keep the friend-facing trip listing current on EVERY publish (both
  // cadences run through here). Read-modify-write on S3 is not atomic, but a
  // concurrently-dropped entry self-heals on that trip's next publish; the
  // `changed` gate keeps duplicate Kafka delivery a true no-op.
  const { index, changed: indexUpdated } = upsertTripsIndex(
    await ports.writer.getJson(TRIPS_INDEX_KEY),
    {
      id: tripId,
      name: data.trip.name,
      startedAt: data.trip.startedAt,
      endedAt: data.trip.endedAt,
      status: data.trip.status,
    },
  )
  if (indexUpdated) await ports.writer.putJson(TRIPS_INDEX_KEY, index, TRIPS_INDEX_CACHE)

  ports.log?.info('published', {
    tripId,
    status: live.status,
    routePoints: data.route.coordinates.length,
    events: data.events.length,
    assetsPublished,
    indexUpdated,
  })

  return {
    tripId,
    status: live.status,
    dataKey,
    liveKey,
    headEventId: live.headEventId,
    lastEventAt: live.lastEventAt,
    stats: data.trip.stats,
    routePoints: data.route.coordinates.length,
    events: data.events.length,
    assetsPublished,
  }
}
