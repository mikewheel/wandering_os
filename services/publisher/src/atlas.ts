import { questionOf, type Logger, type PrivacyZone, type WithheldReason } from '@wos/shared'
import {
  ATLAS_ROUTE_POINTS,
  ATLAS_STRAY_TEXT_MAX,
  atlasStraySchema,
  atlasTripSchema,
  type Atlas,
  type AtlasStray,
  type AtlasTrip,
  type DataJson,
  type LonLat,
  type PublishedAsset,
} from './schema.js'
import { decimate, round6 } from './route.js'
import { scrubEventCoords } from './scrub.js'
import { TRIPS_INDEX_KEY, parseTripsIndex } from './tripsIndex.js'
import { buildPublishedTrip, type WebWriter } from './core.js'
import { publishEventMedia, type AssetStore, type PublishedMediaFiles } from './assets.js'
import type { MediaKind } from './media.js'
import {
  buildWithRevisions,
  deletedAssetKeys,
  reviseSnapshot,
  reviseStrays,
  type RevisionLoader,
} from './revisions.js'
import type { StrayEvent, StraySource, TripLister, TripSource } from './source.js'
import { updateJson } from './updateJson.js'

/**
 * atlas/data.json — the homepage's single data file (PRD §9.7), maintained
 * like trips/index.json: read, change, and write back only if no other writer
 * came first (updateAtlas below). publishTrip upserts the trips half while the
 * live-publisher rewrites the strays half, and a plain overwrite could revert
 * the other half with no guaranteed self-heal. The `changed` gate makes
 * duplicate Kafka delivery a true no-op. The key deliberately ends in
 * `/data.json` so it rides the existing CloudFront `*` + `/data.json` 30 s
 * behavior (infra/lib/web-stack.ts) — zero infra change.
 */
export const ATLAS_KEY = 'atlas/data.json'
export const ATLAS_CACHE = 'public, max-age=30'

/** Stray photos, voice notes and videos publish under `atlas/assets/`, named as on the trip pages. */
export const ATLAS_ASSET_DIR = 'atlas'

const EMPTY_GENERATED_AT = '1970-01-01T00:00:00.000Z'

/**
 * Read whatever sits at atlas/data.json into a valid atlas, salvaging what
 * can be salvaged — a corrupt or foreign object must degrade the atlas,
 * never block a publish. Dropped entries self-heal: every trip publish
 * re-upserts its own entry and every stray regeneration rewrites the strays.
 */
export function parseAtlas(raw: unknown): Atlas {
  const obj = raw as { generatedAt?: unknown; trips?: unknown; strays?: unknown } | null
  const trips = Array.isArray(obj?.trips) ? obj.trips : []
  const strays = Array.isArray(obj?.strays) ? obj.strays : []
  return {
    schema: 'atlas.v1',
    generatedAt:
      typeof obj?.generatedAt === 'string' ? obj.generatedAt : EMPTY_GENERATED_AT,
    trips: trips.flatMap((candidate) => {
      const entry = atlasTripSchema.safeParse(candidate)
      return entry.success ? [entry.data] : []
    }),
    strays: strays.flatMap((candidate) => {
      const entry = atlasStraySchema.safeParse(candidate)
      return entry.success ? [entry.data] : []
    }),
  }
}

/** Newest trip first; id tie-break keeps the order deterministic. */
const byStartedAtDesc = (a: AtlasTrip, b: AtlasTrip): number =>
  b.startedAt.localeCompare(a.startedAt) || a.id.localeCompare(b.id)

/** Temporal stray order; eventId tie-break. */
const byTimeAsc = (a: AtlasStray, b: AtlasStray): number =>
  a.t.localeCompare(b.t) || a.eventId.localeCompare(b.eventId)

/**
 * `changed` compares against the raw stored object (like upsertTripsIndex) so
 * identical re-publishes skip the write entirely; `generatedAt` bumps ONLY on
 * real change, or the timestamp itself would defeat the idempotency gate.
 */
function stamp(
  existing: unknown,
  next: Omit<Atlas, 'schema' | 'generatedAt'>,
  generatedAt: string,
): { atlas: Atlas; changed: boolean } {
  const previous = parseAtlas(existing)
  const candidate: Atlas = { schema: 'atlas.v1', generatedAt: previous.generatedAt, ...next }
  const changed = JSON.stringify(existing) !== JSON.stringify(candidate)
  return { atlas: changed ? { ...candidate, generatedAt } : candidate, changed }
}

/**
 * Upsert one trip's atlas entry (or remove it — `entry === null` is how
 * hidden trips leave the map). The strays half passes through untouched.
 */
export function upsertAtlasTrip(
  existing: unknown,
  tripId: string,
  entry: AtlasTrip | null,
  generatedAt: string,
): { atlas: Atlas; changed: boolean } {
  const current = parseAtlas(existing)
  const kept = current.trips.filter((t) => t.id !== tripId)
  const trips = (entry ? [...kept, entry] : kept).sort(byStartedAtDesc)
  return stamp(existing, { trips, strays: current.strays }, generatedAt)
}

/**
 * trips/index.json entries → placeholder atlas trip entries, used ONLY when
 * the strays writer must create atlas/data.json from nothing (a live stray
 * arrived before the one-time `just publish --atlas` backfill ran). Without
 * this, the fresh object's empty trips half would shadow every already-
 * published trip on the homepage. Geometry and counts are unknown here
 * (bbox/route null, counts 0) — each trip's next publish self-heals its own
 * entry, and the backfill remains the full repair.
 */
export function seedTripsFromIndex(rawIndex: unknown): AtlasTrip[] {
  return parseTripsIndex(rawIndex)
    .trips.map(
      (entry): AtlasTrip => ({
        id: entry.id,
        name: entry.name,
        status: entry.status,
        startedAt: entry.startedAt,
        endedAt: entry.endedAt,
        ...(entry.lastEventAt !== undefined ? { lastEventAt: entry.lastEventAt } : {}),
        bbox: null,
        route: null,
        counts: { events: 0, photos: 0 },
      }),
    )
    .sort(byStartedAtDesc)
}

/** Rewrite the strays half wholesale; the trips half passes through untouched. */
export function replaceAtlasStrays(
  existing: unknown,
  strays: AtlasStray[],
  generatedAt: string,
): { atlas: Atlas; changed: boolean } {
  const current = parseAtlas(existing)
  return stamp(
    existing,
    { trips: current.trips, strays: [...strays].sort(byTimeAsc) },
    generatedAt,
  )
}

/**
 * The one write path for atlas/data.json — every writer (publishTrip's trip
 * upsert, publishAtlasStrays' strays rewrite, the CLI rebuild) merges through
 * here, by a conditional write (updateJson.ts), so a rival's half is never
 * reverted.
 *
 * `mutate` receives `(existing, exists)`: `existing` is the parsed body
 * (null when absent or unreadable) and `exists` distinguishes "no object
 * yet" from "an object we could not parse" — create-time seeding needs that
 * difference.
 */
export const updateAtlas = (
  writer: WebWriter,
  mutate: (
    existing: unknown,
    exists: boolean,
  ) => { atlas: Atlas; changed: boolean } | Promise<{ atlas: Atlas; changed: boolean }>,
  log?: Logger,
): Promise<{ atlas: Atlas; changed: boolean }> =>
  updateJson(
    writer,
    { key: ATLAS_KEY, cacheControl: ATLAS_CACHE, bodyOf: ({ atlas }) => atlas },
    mutate,
    log,
  )

/**
 * A trip's atlas entry, derived from the ALREADY-scrubbed, already-decimated
 * published page content — never from pre-scrub snapshots. Whatever survived
 * onto data.json is by definition safe to summarize here (§9.7).
 */
export function atlasTripEntryFrom(data: DataJson, lastEventAt: string): AtlasTrip {
  const routeCoords = data.route.coordinates
  const allCoords: LonLat[] = [
    ...routeCoords,
    ...data.events.flatMap((event) => (event.coords ? [event.coords] : [])),
  ]
  let bbox: AtlasTrip['bbox'] = null
  if (allCoords.length > 0) {
    let [west, south] = allCoords[0]!
    let [east, north] = allCoords[0]!
    for (const [lon, lat] of allCoords) {
      if (lon < west) west = lon
      if (lon > east) east = lon
      if (lat < south) south = lat
      if (lat > north) north = lat
    }
    bbox = [west, south, east, north]
  }
  return {
    id: data.trip.id,
    name: data.trip.name,
    status: data.trip.status,
    startedAt: data.trip.startedAt,
    endedAt: data.trip.endedAt,
    lastEventAt,
    bbox,
    route: routeCoords.length > 0 ? decimate(routeCoords, ATLAS_ROUTE_POINTS) : null,
    counts: {
      events: data.events.length,
      photos: data.events.filter((event) => event.type === 'photo').length,
    },
  }
}

// ---------------------------------------------------------------------------
// Stray publishing — the untripped half of the atlas.
// ---------------------------------------------------------------------------

export interface AtlasStrayPorts {
  strays: StraySource
  /** always the server-side zone copy (DDB) — scrubbing is retroactive (§4.6) */
  loadZones: () => Promise<PrivacyZone[]>
  assets: AssetStore
  writer: WebWriter
  /** edits and deletes from the ledger; see PublishPorts */
  loadRevisions?: RevisionLoader
  log?: Logger
}

/**
 * Regenerate the strays half of atlas/data.json from the untripped events
 * (already whitelisted by the StraySource): zone-scrub every coordinate,
 * publish photo variants, voice notes and videos under atlas/assets/, keep
 * location-less strays (coords null — they surface temporally). A bot reply
 * names the question it answers when that is a stray in the same atlas. An
 * EMPTY strays set is a valid result — unlike publishTrip, zero events is not
 * an error here. When no atlas object exists yet the create seeds the trips
 * half from trips/index.json (seedTripsFromIndex) so a first stray never
 * publishes an empty-trips homepage over already-published trips.
 */
export async function publishAtlasStrays(
  ports: AtlasStrayPorts,
): Promise<{ strays: number; changed: boolean }> {
  const zones = await ports.loadZones()
  const encoded = new Map<string, Promise<PublishedAsset | null>>()
  const publishAsset = (id: string, s3Key: string): Promise<PublishedAsset | null> => {
    const asset = encoded.get(id) ?? ports.assets.publishPhoto(ATLAS_ASSET_DIR, id, s3Key)
    encoded.set(id, asset)
    return asset
  }
  const cleaned = new Map<string, Promise<PublishedMediaFiles | null>>()
  const publishMedia = (row: StrayEvent, kind: MediaKind): Promise<PublishedMediaFiles | null> => {
    const files =
      cleaned.get(row.id) ??
      publishEventMedia(ports.assets, ATLAS_ASSET_DIR, row.id, row.s3Key, kind, ports.log)
    cleaned.set(row.id, files)
    return files
  }
  const { result: strays, revisions } = await buildWithRevisions(
    async () => (ports.loadRevisions ? ports.loadRevisions(null) : new Map()),
    async (current) => {
      // read again on each attempt, since a new time or place comes from the rows
      const rows = reviseStrays(await ports.strays.loadStrays(), current)
      // a reply's `meta.replyTo` can write the question's id in another case
      const listed = new Map(rows.map((row) => [row.id.toLowerCase(), row.id]))
      const built: AtlasStray[] = []
      for (const row of rows) {
        const coords = scrubEventCoords(row.lat, row.lon, zones)
        const published =
          row.type === 'photo' && row.s3Key !== null ? await publishAsset(row.id, row.s3Key) : null
        const files =
          row.type === 'audio' || row.type === 'video' ? await publishMedia(row, row.type) : null
        // a video's poster takes the place of a photo
        const image = published ?? files?.poster ?? null
        const question = questionOf(row.type, row.replyTo)
        const replyTo = question === undefined ? undefined : listed.get(question)
        built.push({
          eventId: row.id,
          type: row.type,
          t: row.t,
          coords: coords ? [round6(coords.lon), round6(coords.lat)] : null,
          text: row.text === null ? null : row.text.slice(0, ATLAS_STRAY_TEXT_MAX),
          asset: image?.src ?? null,
          thumb: image?.thumb ?? null,
          ...(replyTo === undefined ? {} : { replyTo }),
          ...(files ? { media: files.media } : {}),
        })
      }
      return built
    },
  )

  const { changed } = await updateAtlas(
    ports.writer,
    async (existing, exists) => {
      const generatedAt = new Date().toISOString()
      if (!exists) {
        // Creating the atlas from nothing: a live stray beat the backfill, so
        // seed the trips half from trips/index.json (see seedTripsFromIndex)
        // instead of shadowing every published trip behind an empty list.
        return {
          atlas: {
            schema: 'atlas.v1',
            generatedAt,
            trips: seedTripsFromIndex(await ports.writer.getJson(TRIPS_INDEX_KEY)),
            strays: [...strays].sort(byTimeAsc),
          },
          changed: true,
        }
      }
      return replaceAtlasStrays(existing, strays, generatedAt)
    },
    ports.log,
  )
  const purge = deletedAssetKeys(ATLAS_ASSET_DIR, revisions)
  if (purge.length > 0) await ports.writer.deleteKeys(purge)
  ports.log?.info('atlas strays regenerated', { strays: strays.length, changed })
  return { strays: strays.length, changed }
}

// ---------------------------------------------------------------------------
// Full rebuild — `just publish --atlas` (one-time backfill / repair).
// ---------------------------------------------------------------------------

export interface AtlasRebuildPorts extends AtlasStrayPorts {
  trips: TripLister
  source: TripSource
  /**
   * ledger TRIP#<id>/STATE visibility (hidden, held or deleted) — absent
   * port/fields = visible; a failing read throws and fails the rebuild (fail
   * closed, see aws.ts)
   */
  withheldReason?: (tripId: string) => Promise<WithheldReason | null>
  /**
   * Whether the trip's `trip_start` is stored in the ledger. Absent, every
   * trip counts as started; a failing read fails the rebuild.
   */
  tripStarted?: (tripId: string) => Promise<boolean>
}

/**
 * The rebuilt trips, with one exception: an entry that a publish added or
 * changed since the rebuild started stays. It matches the trip's page, privacy
 * zones included, and what the rebuild loaded can be older. A placeholder from
 * seedTripsFromIndex, which has no events, is replaced.
 */
function keepNewer(atStart: AtlasTrip[], now: AtlasTrip[], rebuilt: AtlasTrip[]): AtlasTrip[] {
  const before = new Map(atStart.map((trip) => [trip.id, JSON.stringify(trip)]))
  const newer = now.filter(
    (trip) => trip.counts.events > 0 && JSON.stringify(trip) !== before.get(trip.id),
  )
  const kept = new Set(newer.map((trip) => trip.id))
  return [...newer, ...rebuilt.filter((trip) => !kept.has(trip.id))].sort(byStartedAtDesc)
}

/**
 * Force-rebuild the FULL atlas: every visible trip (graph primary / archive
 * fallback, same derivation the per-publish upsert uses — snapshot → scrub →
 * build → summarize) plus every stray. Replaces both halves wholesale (via
 * the same conditional-write path as the incremental writers); this is the
 * backfill for data published before the atlas existed.
 *
 * A trip whose notes arrived ahead of its trip_start is left out, because that
 * event names the trip and can hold it until it ends (PRD §9.3). One that has
 * been published is on trips/index.json and stays listed: the final pass
 * publishes a trip without its trip_start when asked to.
 *
 * Other writers change the file while the trips load. An entry that a publish
 * added or changed meanwhile stays (keepNewer), and a trip that was taken down
 * is left out, because the ledger is asked again when the file is written.
 */
export async function rebuildAtlas(
  ports: AtlasRebuildPorts,
): Promise<{ trips: number; strays: number }> {
  const withheld = async (tripId: string): Promise<WithheldReason | null> =>
    ports.withheldReason ? ports.withheldReason(tripId) : null
  const zones = await ports.loadZones()
  // In this order: a publish writes the index first, so a trip that is on the
  // atlas by now is on the index too. One that joins the atlas later counts as
  // newer below.
  const atStart = parseAtlas(await ports.writer.getJson(ATLAS_KEY))
  const index = parseTripsIndex(await ports.writer.getJson(TRIPS_INDEX_KEY))
  const published = new Set(index.trips.map((trip) => trip.id))
  const entries: AtlasTrip[] = []
  for (const tripId of [...new Set(await ports.trips.listTripIds())]) {
    // Read first: trip_start and its hold are stored in one write, so a trip
    // found started here has its hold in the row the next read finds.
    const started = ports.tripStarted ? await ports.tripStarted(tripId) : true
    if (await withheld(tripId)) continue
    if (!started && !published.has(tripId)) {
      ports.log?.warn('atlas rebuild skipped a trip without a trip_start', { tripId })
      continue
    }
    try {
      const snapshot = reviseSnapshot(
        await ports.source.load(tripId),
        ports.loadRevisions ? await ports.loadRevisions(tripId) : new Map(),
      )
      // Assets are not re-encoded for the atlas — trip entries carry no asset
      // references; the per-trip pages own their photos.
      const { data, live } = await buildPublishedTrip(snapshot, zones, async () => null)
      entries.push(atlasTripEntryFrom(data, live.lastEventAt))
    } catch (err) {
      // no publishable events / unknown trip — not publishable, not on the atlas
      ports.log?.warn('atlas rebuild skipped a trip', { tripId, err })
    }
  }

  const writeTrips = () =>
    updateAtlas(
      ports.writer,
      async (existing) => {
        const now = parseAtlas(existing)
        const listed = keepNewer(atStart.trips, now.trips, entries)
        const reasons = await Promise.all(listed.map((trip) => withheld(trip.id)))
        const trips = listed.filter((_, i) => reasons[i] === null)
        return stamp(existing, { trips, strays: now.strays }, new Date().toISOString())
      },
      ports.log,
    )
  await writeTrips()
  // The API's DELETE hides a trip in the ledger, then removes its entry from
  // this file. A DELETE that read the file before the write above found no
  // entry for a trip that is new there, so the ledger is asked once more. When
  // there is no such trip, this pass writes nothing.
  const { atlas } = await writeTrips()

  const { strays } = await publishAtlasStrays(ports)
  const result = { trips: atlas.trips.length, strays }
  ports.log?.info('atlas rebuilt', result)
  return result
}
