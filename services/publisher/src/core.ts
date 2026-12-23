import {
  localDayOf,
  questionOf,
  STAY_ZONE_MARGIN_M,
  type Logger,
  type PrivacyZone,
  type WithheldReason,
} from '@wos/shared'
import {
  storedStaysSchema,
  type DataJson,
  type LiveJson,
  type PublishedAsset,
  type PublishedEvent,
  type PublishedStats,
} from './schema.js'
import { decimate, round6 } from './route.js'
import { scrubEventCoords, scrubTrackPoints } from './scrub.js'
import { removeFromTripsIndex, updateTripsIndex, upsertTripsIndex } from './tripsIndex.js'
import { atlasTripEntryFrom, parseAtlas, updateAtlas, upsertAtlasTrip } from './atlas.js'
import { createPageFiles, tripAssetDir, type AssetStore, type PublishedMediaFiles } from './assets.js'
import type { MediaKind } from './media.js'
import {
  buildWithRevisions,
  deletedAssetKeys,
  reviseSnapshot,
  reviseStays,
  type RevisionLoader,
} from './revisions.js'
import type { SnapshotEvent, SnapshotStay, TripSnapshot, TripSource } from './source.js'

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
  /** stays seen on the bus, which the graph may not have yet */
  newStays?: SnapshotStay[]
  liveStats?: LiveStatsInput
  /**
   * Publishes the cleaned file of a voice note or video, with a video's
   * poster; `null` publishes the event without them. Called for every voice
   * note and video, with or without an original. Absent, no media is
   * published.
   */
  publishMedia?: (event: SnapshotEvent, kind: MediaKind) => Promise<PublishedMediaFiles | null>
}

export interface PublishedTripFiles {
  data: DataJson
  live: LiveJson
}

/**
 * The pure center of both publishers (final pass §9.2 and live §9.3):
 * snapshot + zones → scrubbed, simplified, schema-exact data.json/live.json.
 * `publishAsset` is called for each photo that carries an original, and
 * `opts.publishMedia` for each voice note and video.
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

  const stayByStart = new Map(
    [...(opts.newStays ?? []), ...snapshot.stays].map((stay) => [stay.start, stay]),
  )
  const allStays = [...stayByStart.values()].sort(
    (a, b) => Date.parse(a.start) - Date.parse(b.start),
  )
  const stays = scrubTrackPoints(allStays, zones, { marginM: STAY_ZONE_MARGIN_M }).map((stay) => ({
    coords: [round6(stay.lon), round6(stay.lat)] as [number, number],
    start: stay.start,
    end: stay.end,
    durationMin: stay.durationMin,
  }))

  // a reply's `meta.replyTo` can write the question's id in another case
  const listed = new Map(snapshot.events.map((event) => [event.id.toLowerCase(), event.id]))
  const events: PublishedEvent[] = []
  for (const event of snapshot.events) {
    const coords = scrubEventCoords(event.lat, event.lon, zones)
    const asset =
      event.type === 'photo' && event.s3Key !== null ? await publishAsset(event) : null
    const files =
      (event.type === 'audio' || event.type === 'video') && opts.publishMedia
        ? await opts.publishMedia(event, event.type)
        : null
    const question = questionOf(event.type, event.replyTo)
    events.push({
      id: event.id,
      type: event.type,
      t: event.t,
      text: event.text,
      coords: coords ? [round6(coords.lon), round6(coords.lat)] : null,
      // a zone's decoy keeps the mark, and a dropped place has none
      ...(coords && event.anchorId != null ? { coordsFrom: 'route' as const } : {}),
      // a video's poster takes the place of a photo
      asset: asset ?? files?.poster ?? null,
      replyTo: (question === undefined ? undefined : listed.get(question)) ?? null,
      // written only with a value, so pages published before stay valid
      ...(files ? { media: files.media } : {}),
      ...(event.transcript ? { transcript: event.transcript } : {}),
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
      tzOffsetMin: snapshot.tzOffsetMin,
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
  /** delete these keys; a key that does not exist is fine */
  deleteKeys(keys: string[]): Promise<void>
  /**
   * `getJson` plus the version tag a conditional write needs. `null` when the
   * object is absent; `body: null` with a real etag when the object exists
   * but is unreadable, so a conditional write can still atomically replace it.
   */
  getJsonWithEtag(key: string): Promise<{ body: unknown; etag: string } | null>
  /**
   * Conditional write (optimistic concurrency): `etag === null` requires the
   * key to not exist yet (If-None-Match: *), a string requires the stored
   * version to still match (If-Match). Returns false when the precondition
   * lost a race — the caller re-reads and retries. Real faults throw.
   */
  putJsonIf(
    key: string,
    body: unknown,
    cacheControl: string,
    etag: string | null,
  ): Promise<boolean>
}

export interface PublishPorts {
  source: TripSource
  /** always the server-side zone copy (DDB) — scrubbing is retroactive (§4.6) */
  loadZones: () => Promise<PrivacyZone[]>
  assets: AssetStore
  writer: WebWriter
  /**
   * Why friends may not see the trip, from its ledger `TRIP#<id>/STATE` row:
   * `deleted` for a trip removed by `trip_delete`, `hidden` for the takedown
   * overlay (UNPUBLISH plan), `held` for a trip held until it ends (§9.3),
   * `null` when it is visible. Drives BOTH the
   * publish takedown guard and the atlas exclusion (§9.7). Absent port,
   * absent fields, or a missing table (older CLI environments without
   * WOS_LEDGER_TABLE) all mean visible — both λs and `just publish` wire it —
   * but a FAILING read throws and fails the publish (fail closed): a
   * transient throttle must never silently re-publish or re-expose a
   * withheld trip on the public atlas.
   */
  withheldReason?: (tripId: string) => Promise<WithheldReason | null>
  /**
   * Edits and deletes from the ledger, applied over the snapshot because the
   * graph-writer may still be behind. Absent in environments without a ledger
   * table; a failing read fails the publish.
   */
  loadRevisions?: RevisionLoader
  log?: Logger
}

export interface PublishResult {
  tripId: string
  status: 'live' | 'archived'
  /** the trip's end as the page shows it, null while it is live */
  endedAt: string | null
  dataKey: string
  liveKey: string
  headEventId: string
  lastEventAt: string
  stats: PublishedStats
  routePoints: number
  events: number
  assetsPublished: number
  /** voice notes and videos published with their file */
  mediaPublished: number
  /** the page was built from the archive and can lack events of the graph (`TripSnapshot`) */
  fromFallback: boolean
}

/** The takedown outcome: the trip has no page and is on neither list. */
export interface HiddenTripResult {
  tripId: string
  status: 'hidden'
  /**
   * why the trip is withheld: a trip_delete removed it, the owner hid it, or
   * it is held until it ends
   */
  reason: WithheldReason
  deletedObjects: number
  indexUpdated: boolean
}

export type PublishOutcome = PublishResult | HiddenTripResult

/**
 * The trip with the stays that its page shows and its source lacks. Without
 * them an edit made while the graph is paused would take every stay off the
 * page, until the next publish from the graph. They go through the deletes and
 * the privacy zones again like the stays of the source.
 */
async function withStaysOfPage(snapshot: TripSnapshot, writer: WebWriter): Promise<TripSnapshot> {
  if (!snapshot.staysIncomplete) return snapshot
  const page = storedStaysSchema.safeParse(await writer.getJson(dataKeyFor(snapshot.tripId)))
  const held = new Set(snapshot.stays.map((stay) => stay.start))
  const missing = (page.data?.stays ?? []).filter((stay) => !held.has(stay.start))
  return {
    ...snapshot,
    stays: [
      ...snapshot.stays,
      ...missing.map(({ coords: [lon, lat], ...stay }) => ({ ...stay, lat, lon })),
    ],
    totalEvents: snapshot.totalEvents + missing.length,
  }
}

/**
 * Publish one trip (PRD §9.2): pull → scrub → simplify → re-encode assets →
 * overwrite `trips/<tripId>/{data,live}.json`. Idempotent by key overwrite —
 * re-publishing a trip replaces it.
 *
 * Visibility guard (UNPUBLISH plan step 3, the critical bit): the ledger
 * overlay is read FIRST — and re-read AFTER the slow build, right before the
 * first web write. A withheld trip (hidden by the owner, or held until it
 * ends, §9.3) produces ZERO web writes — instead any
 * residual `trips/<id>/*` objects are deleted, the trip leaves
 * trips/index.json, AND the trip leaves the homepage atlas (§9.7), so a stray
 * publish (CLI, replayed Kafka batch, manual λ invoke) re-hides rather than
 * re-exposes. Removing it from the atlas is the cross-feature bit neither the
 * publish/unpublish nor the atlas work owned alone: without it, the
 * fully-public homepage would keep showing a taken-down trip's name, route
 * and bbox. The re-check closes the takedown race: source load + sharp run
 * minutes, and an unpublish landing inside that window must not be overwritten
 * by the publish that started before it (the re-check runs after the asset
 * writes, so the takedown branch also sweeps photos published during the
 * build). A third read follows the last write, for an unpublish that ran while
 * the files were written: its sweep missed the ones written after it, and the
 * takedown branch removes them. Duplicate delivery stays a no-op: the residual
 * delete finds nothing and the index/atlas `changed` gates skip the write. A
 * FAILING visibility read throws and fails the whole publish (fail CLOSED — the
 * ESM/CLI retries); it must never silently proceed as visible, or a transient
 * throttle could re-expose an owner-hidden trip.
 *
 * Edits and deletes are read from the ledger the same way, before and after
 * the build. A change between the two starts the build over from a fresh
 * snapshot, and so does a build that encoded a photo or cleaned a recording,
 * because the trip goes on meanwhile (`buildWithRevisions`). The photos and
 * voice notes of deleted events leave the web bucket once the new data.json
 * no longer names them, and a stay leaves the page when a deleted event with
 * coordinates was captured inside it.
 */
export async function publishTrip(
  tripId: string,
  ports: PublishPorts,
  opts: BuildOptions = {},
): Promise<PublishOutcome> {
  const takedown = async (reason: WithheldReason): Promise<HiddenTripResult> => {
    const deletedObjects = await ports.writer.deletePrefix(tripPathFor(tripId))
    const { changed: indexUpdated } = await updateTripsIndex(
      ports.writer,
      (existing) => removeFromTripsIndex(existing, tripId),
      ports.log,
    )
    // A hidden trip must ALSO leave the homepage atlas (§9.7) — the atlas
    // lives outside the swept trips/<id>/ prefix, so the takedown edits it
    // explicitly, through the same conditional-write path publishTrip's upsert
    // uses (entry=null removes; the strays half passes through untouched). When
    // no atlas object exists yet we must NOT materialize an empty one — there
    // is nothing to take down — so the mutate reports no change and skips the
    // write, keeping a hidden trip's replay a true zero-write no-op. The
    // `changed` gate likewise no-ops when the trip was never listed.
    const { changed: atlasUpdated } = await updateAtlas(
      ports.writer,
      (existing, exists) =>
        exists
          ? upsertAtlasTrip(existing, tripId, null, new Date().toISOString())
          : { atlas: parseAtlas(existing), changed: false },
      ports.log,
    )
    ports.log?.info(`${reason} — takedown enforced instead of publish`, {
      tripId,
      reason,
      deletedObjects,
      indexUpdated,
      atlasUpdated,
    })
    return { tripId, status: 'hidden', reason, deletedObjects, indexUpdated }
  }
  const withheld = async (): Promise<WithheldReason | null> =>
    ports.withheldReason ? ports.withheldReason(tripId) : null

  const withheldBefore = await withheld()
  if (withheldBefore) return takedown(withheldBefore)

  const zones = await ports.loadZones()

  const assetDir = tripAssetDir(tripId)
  const files = createPageFiles(ports.assets, assetDir, ports.log)
  const {
    result: { data, live, fromFallback },
    revisions,
  } = await buildWithRevisions(
    async () => (ports.loadRevisions ? ports.loadRevisions(tripId) : new Map()),
    // Each attempt reads the trip again, for what arrived while the last one built.
    async (current) => {
      const snapshot = await withStaysOfPage(await ports.source.load(tripId), ports.writer)
      const built = await buildPublishedTrip(
        reviseSnapshot(snapshot, current),
        zones,
        (event) => files.photo(event.id, event.s3Key!),
        {
          ...opts,
          // The graph-writer forwards the stays it drops, so a stay from the bus passes the same check.
          newStays: reviseStays(opts.newStays ?? [], snapshot, current),
          publishMedia: (event, kind) => files.media(event.id, event.s3Key, kind),
        },
      )
      return { ...built, fromFallback: snapshot.fromFallback ?? false }
    },
    files.made,
  )
  const assetsPublished = data.events.filter((event) => event.asset !== null).length
  const mediaPublished = data.events.filter((event) => event.media !== undefined).length

  // Re-check before writing: an unpublish issued during the minutes-long
  // build above must win — otherwise this publish would silently resurrect
  // the taken-down page (and a retried DELETE used to short-circuit, leaving
  // no API path to remove it again).
  const withheldAfter = await withheld()
  if (withheldAfter) return takedown(withheldAfter)

  const dataKey = dataKeyFor(tripId)
  const liveKey = liveKeyFor(tripId)
  await ports.writer.putJson(dataKey, data, DATA_JSON_CACHE)
  await ports.writer.putJson(liveKey, live, LIVE_JSON_CACHE)
  const purge = deletedAssetKeys(assetDir, revisions)
  if (purge.length > 0) await ports.writer.deleteKeys(purge)

  // Keep the friend-facing trip listing current on EVERY publish (both
  // cadences run through here). The `changed` gate keeps duplicate Kafka
  // delivery a true no-op.
  const { changed: indexUpdated } = await updateTripsIndex(
    ports.writer,
    (existing) =>
      upsertTripsIndex(existing, {
        id: tripId,
        name: data.trip.name,
        startedAt: data.trip.startedAt,
        endedAt: data.trip.endedAt,
        status: data.trip.status,
        lastEventAt: live.lastEventAt,
      }),
    ports.log,
  )

  // The homepage atlas (§9.7) is maintained beside the index, derived from
  // the ALREADY-scrubbed `data` this publish just produced — never from
  // pre-scrub snapshots. The strays half has a writer of its own (the
  // live-publisher), which updateAtlas' conditional write keeps. A trip found
  // hidden above never reaches here: `takedown()` removes it from the atlas.
  const { changed: atlasUpdated } = await updateAtlas(
    ports.writer,
    (existing) =>
      upsertAtlasTrip(
        existing,
        tripId,
        atlasTripEntryFrom(data, live.lastEventAt),
        new Date().toISOString(),
      ),
    ports.log,
  )

  // The API's DELETE hides the trip in the ledger, then empties the page and
  // takes the trip off both lists. When it did so between two of the writes
  // above, the later ones are still public.
  const withheldSince = await withheld()
  if (withheldSince) return takedown(withheldSince)

  ports.log?.info('published', {
    tripId,
    status: live.status,
    routePoints: data.route.coordinates.length,
    events: data.events.length,
    assetsPublished,
    mediaPublished,
    indexUpdated,
    atlasUpdated,
  })

  return {
    tripId,
    status: live.status,
    endedAt: data.trip.endedAt,
    dataKey,
    liveKey,
    headEventId: live.headEventId,
    lastEventAt: live.lastEventAt,
    stats: data.trip.stats,
    routePoints: data.route.coordinates.length,
    events: data.events.length,
    assetsPublished,
    mediaPublished,
    fromFallback,
  }
}
