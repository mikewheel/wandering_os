import {
  applyRevisions,
  deletedFixTimesIn,
  envelopeSchema,
  geoOf,
  haversineMeters,
  holdsDeletedFix,
  stayWindowOf,
  type Envelope,
  type GraphClient,
  type Logger,
} from '@wos/shared'
import { PUBLISHED_EVENT_TYPES, type PublishedEventType } from './schema.js'

/**
 * A trip, as the publisher needs it — provider-agnostic so the same core
 * publishes from the graph (primary) or straight from the S3 archive
 * (fallback): publishing never *requires* the graph to be up (PRD §9.2,
 * §16.7 #5).
 */
export interface TrackFix {
  /** eventId, so a deleted fix can be taken off the route */
  id?: string
  lat: number
  lon: number
  /** epoch ms */
  t: number
}

export interface SnapshotStay {
  lat: number
  lon: number
  start: string
  end: string
  durationMin: number
}

export interface SnapshotEvent {
  id: string
  type: PublishedEventType
  /** ISO createdAt */
  t: string
  text: string | null
  lat: number | null
  lon: number | null
  /**
   * The fix whose place this event borrows, set only when the event has no
   * coordinates of its own. The page marks such a place (`coordsFrom`).
   */
  anchorId?: string | null
  s3Key: string | null
  replyTo: string | null
  /** the app's transcript of a voice note or video (graph-writer labels.ts) */
  transcript?: string | null
}

export interface TripSnapshot {
  tripId: string
  name: string | null
  startedAt: string | null
  endedAt: string | null
  summary: string | null
  status: 'live' | 'archived'
  tzOffsetMin: number | null
  /** raw TRACK members in order — scrubbing/simplification happen in the core */
  track: TrackFix[]
  /** full-track meters (TRACK edge sum / haversine chain) — stats.km source */
  trackMeters: number
  stays: SnapshotStay[]
  /**
   * Capture times, in epoch ms, of deleted events with coordinates that the
   * source has already left out of `track`. The archive source fills it.
   */
  deletedFixTimes?: number[]
  /** content events in (t, seq) order */
  events: SnapshotEvent[]
  /** every event of the trip, raw ticks included — stats.events source */
  totalEvents: number
}

export interface TripSource {
  load(tripId: string): Promise<TripSnapshot>
}

export class TripNotFoundError extends Error {
  constructor(tripId: string) {
    super(`trip ${tripId} not found`)
  }
}

/** Non-Geo content events anchor to the nearest fix within 15 min (PRD §6.1). */
const AT_WINDOW_MS = 900_000

const PUBLISHED_TYPE_SET = new Set<string>(PUBLISHED_EVENT_TYPES)

// ---------------------------------------------------------------------------
// Graph source
// ---------------------------------------------------------------------------

const num = (v: unknown): number | null => (typeof v === 'number' ? v : null)
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)

/**
 * Reads the projection the graph-writer maintains (PRD §6): route from the
 * trip's :Geo members, km from the writer-computed TRACK edge weights, content
 * events with coords from self or the AT anchor, and for a bot reply its
 * question, from REPLIES_TO or else the `replyTo` the reply node keeps. An
 * event with coordinates of its own keeps them and has no `anchorId`, also
 * when graph writes that overlapped left it an AT edge.
 * Queries stay inside the openCypher common subset (aura + neptune).
 */
export function createGraphTripSource(graph: GraphClient): TripSource {
  return {
    async load(tripId) {
      const [trip] = await graph.read(
        `MATCH (t:Trip {tripId:$tripId})
         RETURN t.name AS name, t.startedAt AS startedAt, t.endedAt AS endedAt,
                t.summary AS summary, t.status AS status, t.tz AS tz`,
        { tripId },
      )
      if (!trip) throw new TripNotFoundError(tripId)

      const trackRows = await graph.read(
        `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(g:Geo)
         WHERE NOT g:Stay
         WITH g ORDER BY g.t, g.seq
         RETURN g.eventId AS id, g.lat AS lat, g.lon AS lon, g.t AS t`,
        { tripId },
      )
      const [meters] = await graph.read(
        `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(:Geo)-[r:TRACK]->(:Geo)
         RETURN coalesce(sum(r.meters), 0.0) AS meters`,
        { tripId },
      )
      const stayRows = await graph.read(
        `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(s:Stay)
         WITH s ORDER BY s.t
         RETURN s.lat AS lat, s.lon AS lon, s.createdAt AS createdAt,
                s.durationMin AS durationMin, s.endT AS endT`,
        { tripId },
      )
      const eventRows = await graph.read(
        `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(e:Event)
         WHERE e.type IN $types
         OPTIONAL MATCH (e)-[:AT]->(g:Geo)
         OPTIONAL MATCH (e)-[:REPLIES_TO]->(q:Event)
         WITH e, g, q ORDER BY e.t, e.seq
         RETURN e.eventId AS id, e.type AS type, e.createdAt AS createdAt,
                e.text AS text, coalesce(e.lat, g.lat) AS lat,
                coalesce(e.lon, g.lon) AS lon,
                CASE WHEN e.lat IS NULL OR e.lon IS NULL THEN g.eventId END AS anchorId,
                e.s3Key AS s3Key, coalesce(q.eventId, e.replyTo) AS replyTo,
                e.transcript AS transcript`,
        { tripId, types: [...PUBLISHED_EVENT_TYPES] },
      )
      const [count] = await graph.read(
        `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(e:Event) RETURN count(e) AS n`,
        { tripId },
      )

      const endedAt = str(trip.endedAt)
      const status =
        trip.status === 'live' || trip.status === 'archived'
          ? trip.status
          : endedAt !== null
            ? 'archived'
            : 'live'

      return {
        tripId,
        name: str(trip.name),
        startedAt: str(trip.startedAt),
        endedAt,
        summary: str(trip.summary),
        status,
        tzOffsetMin: num(trip.tz),
        track: trackRows.map((row) => ({
          id: row.id as string,
          lat: row.lat as number,
          lon: row.lon as number,
          t: row.t as number,
        })),
        trackMeters: (meters?.meters as number | undefined) ?? 0,
        stays: stayRows.map((row) => {
          const start = row.createdAt as string
          const durationMin = num(row.durationMin) ?? 0
          // a stay stored before `endT` existed ends at its rounded duration
          const endT = num(row.endT) ?? Date.parse(start) + durationMin * 60_000
          return {
            lat: row.lat as number,
            lon: row.lon as number,
            start,
            end: new Date(endT).toISOString(),
            durationMin,
          }
        }),
        events: eventRows.map((row) => ({
          id: row.id as string,
          type: row.type as PublishedEventType,
          t: row.createdAt as string,
          text: str(row.text),
          lat: num(row.lat),
          lon: num(row.lon),
          anchorId: str(row.anchorId),
          s3Key: str(row.s3Key),
          replyTo: str(row.replyTo),
          transcript: str(row.transcript),
        })),
        totalEvents: (count?.n as number | undefined) ?? 0,
      }
    },
  }
}

// ---------------------------------------------------------------------------
// S3-archive source
// ---------------------------------------------------------------------------

/**
 * How long a publish tries to reach the graph before it reads the archive
 * instead, in milliseconds. The driver alone would wait for 30
 * seconds or more, and an edit or delete reaches the page only after that.
 */
export const GRAPH_WAIT_MS = 5_000

/** The archive as the source needs it — S3 in production, in-memory in tests. */
export interface ArchiveReader {
  /** keys of `events/…/event.json` objects */
  listEventKeys(): AsyncIterable<string>
  get(key: string): Promise<string>
}

/**
 * Events read from the archive at a time. The AWS SDK opens 50 connections,
 * but has retries for only 35 requests that fail at the same moment.
 */
const ARCHIVE_READS = 25

/** Every archived envelope, in the order of the keys. The first failure ends the reading. */
async function readArchive(reader: ArchiveReader): Promise<Envelope[]> {
  const keys: string[] = []
  for await (const key of reader.listEventKeys()) keys.push(key)
  const envelopes: Envelope[] = []
  let next = 0
  const readOn = async () => {
    try {
      while (next < keys.length) {
        const i = next++
        envelopes[i] = envelopeSchema.parse(JSON.parse(await reader.get(keys[i]!)))
      }
    } catch (err) {
      next = keys.length
      throw err
    }
  }
  await Promise.all(Array.from({ length: ARCHIVE_READS }, readOn))
  return envelopes
}

const seqOf = (env: Envelope): string => env.seq ?? ''

/** The stay in a stay event, or null when the event has no position. It ends at `meta.end`. */
export function stayOf(env: Envelope): SnapshotStay | null {
  const geo = geoOf(env)
  if (!geo) return null
  const durationMin = typeof env.meta.durationMin === 'number' ? env.meta.durationMin : 0
  return {
    lat: geo.lat,
    lon: geo.lon,
    start: env.createdAt,
    end: new Date(stayWindowOf(env).endT).toISOString(),
    durationMin,
  }
}

/** The fix nearest in time within 15 min; on a tie the earlier one, as the graph-writer does. */
export function nearestFix(track: TrackFix[], t: number): TrackFix | undefined {
  let best: TrackFix | undefined
  for (const fix of track) {
    const dt = Math.abs(fix.t - t)
    if (dt > AT_WINDOW_MS) continue
    if (!best || dt < Math.abs(best.t - t)) best = fix
  }
  return best
}

/** The app's transcript of a voice note or video, kept as the graph-writer keeps it. */
function transcriptOf(env: Envelope): string | null {
  const transcript = env.meta.transcript
  return (env.type === 'audio' || env.type === 'video') &&
    typeof transcript === 'string' &&
    transcript !== ''
    ? transcript
    : null
}

/**
 * Rebuild the snapshot from raw envelopes — the same projection rules the
 * graph-writer applies (TRACK = Geo events minus stays, AT = nearest fix
 * within 15 min, edits and deletes applied, no stay around a deleted fix),
 * recomputed here so the S3 archive alone can publish a trip. Exported for the
 * live-publisher's tests.
 */
export function buildSnapshotFromEnvelopes(
  tripId: string,
  all: Envelope[],
): TripSnapshot {
  const inTrip = all.filter((env) => env.tripId === tripId)
  const fixTimes = deletedFixTimesIn(inTrip)
  const envelopes = applyRevisions(inTrip)
    .filter((env) => env.type !== 'stay' || !holdsDeletedFix(stayWindowOf(env), fixTimes))
    .sort((a, b) => {
      const dt = Date.parse(a.createdAt) - Date.parse(b.createdAt)
      return dt !== 0 ? dt : seqOf(a) < seqOf(b) ? -1 : seqOf(a) > seqOf(b) ? 1 : 0
    })
  if (envelopes.length === 0) throw new TripNotFoundError(tripId)

  const track: TrackFix[] = []
  const stays: SnapshotStay[] = []
  let trackMeters = 0
  for (const env of envelopes) {
    if (env.type === 'stay') {
      const stay = stayOf(env)
      if (stay) stays.push(stay)
      continue
    }
    const geo = geoOf(env)
    if (!geo) continue
    const previous = track.at(-1)
    if (previous) {
      trackMeters += haversineMeters(previous.lat, previous.lon, geo.lat, geo.lon)
    }
    track.push({ id: env.eventId, lat: geo.lat, lon: geo.lon, t: Date.parse(env.createdAt) })
  }

  const events: SnapshotEvent[] = envelopes
    .filter((env) => PUBLISHED_TYPE_SET.has(env.type))
    .map((env) => {
      const geo = geoOf(env)
      const anchor = geo ? undefined : nearestFix(track, Date.parse(env.createdAt))
      return {
        id: env.eventId,
        type: env.type as PublishedEventType,
        t: env.createdAt,
        text: env.text,
        lat: (geo ?? anchor)?.lat ?? null,
        lon: (geo ?? anchor)?.lon ?? null,
        anchorId: anchor?.id ?? null,
        s3Key: typeof env.meta.s3Key === 'string' ? env.meta.s3Key : null,
        replyTo:
          env.type === 'bot_reply' && typeof env.meta.replyTo === 'string'
            ? env.meta.replyTo
            : null,
        transcript: transcriptOf(env),
      }
    })

  const start = envelopes.find((env) => env.type === 'trip_start')
  const end = envelopes.find((env) => env.type === 'trip_end')
  const summary = envelopes.find((env) => env.type === 'trip_summary')

  return {
    tripId,
    name: start?.text ?? null,
    startedAt: start?.createdAt ?? envelopes[0]!.createdAt,
    endedAt: end?.createdAt ?? null,
    summary: summary?.text ?? null,
    status: end ? 'archived' : 'live',
    tzOffsetMin: start?.tzOffsetMin ?? envelopes[0]!.tzOffsetMin,
    track,
    trackMeters,
    stays,
    deletedFixTimes: fixTimes,
    events,
    totalEvents: envelopes.length,
  }
}

/**
 * The ledger/S3 fallback of PRD §9.2: read `events/…/event.json`, filter to
 * the trip, and rebuild. O(archive) reads — fine at personal scale (replay
 * walks the same prefix); a `trips/<id>/` index is the obvious upgrade if the
 * archive ever outgrows it.
 */
export function createArchiveTripSource(reader: ArchiveReader): TripSource {
  return {
    async load(tripId) {
      return buildSnapshotFromEnvelopes(tripId, await readArchive(reader))
    },
  }
}

// ---------------------------------------------------------------------------
// Stray sources — untripped events for the atlas (PRD §9.7)
// ---------------------------------------------------------------------------

/** An untripped event, already filtered to PUBLISHED_EVENT_TYPES. */
export interface StrayEvent {
  id: string
  type: PublishedEventType
  /** ISO createdAt */
  t: string
  text: string | null
  lat: number | null
  lon: number | null
  s3Key: string | null
  /** the question a bot reply answers, so that a delete of the question removes the reply (revisions.ts) */
  replyTo?: string
}

export interface StraySource {
  loadStrays(): Promise<StrayEvent[]>
}

/**
 * Envelopes → stray rows: tripId===null AND whitelisted type only. Strays
 * have no AT anchors (they live outside every trip's spines, graph-writer
 * writer.ts), so coordinates come from the event itself or nowhere.
 */
export function strayEventsFromEnvelopes(all: Envelope[]): StrayEvent[] {
  return applyRevisions(all)
    // Synthetic (smoke) events are `meta.smoke:true` — never publish them,
    // so `publish --from-archive` also excludes any leaked post-deploy smoke.
    .filter((env) => env.tripId === null && env.meta.smoke !== true && PUBLISHED_TYPE_SET.has(env.type))
    .sort((a, b) => {
      const dt = Date.parse(a.createdAt) - Date.parse(b.createdAt)
      return dt !== 0 ? dt : seqOf(a) < seqOf(b) ? -1 : seqOf(a) > seqOf(b) ? 1 : 0
    })
    .map((env) => {
      const geo = geoOf(env)
      const replyTo = env.type === 'bot_reply' ? str(env.meta.replyTo) : null
      return {
        id: env.eventId,
        type: env.type as PublishedEventType,
        t: env.createdAt,
        text: env.text,
        lat: geo?.lat ?? null,
        lon: geo?.lon ?? null,
        s3Key: typeof env.meta.s3Key === 'string' ? env.meta.s3Key : null,
        ...(replyTo === null ? {} : { replyTo }),
      }
    })
}

/**
 * Graph primary: untripped events are standalone Event nodes with no incoming
 * INCLUDES edge (graph-writer writer.ts). The OPTIONAL MATCH + null filter
 * stays inside the openCypher common subset (aura + neptune).
 */
export function createGraphStraySource(graph: GraphClient): StraySource {
  return {
    async loadStrays() {
      const rows = await graph.read(
        // `AND NOT e:Synthetic` drops post-deploy smoke nodes so they never
        // reach the public atlas (openCypher common subset — aura + neptune).
        `MATCH (e:Event)
         WHERE e.type IN $types AND NOT e:Synthetic
         OPTIONAL MATCH (t:Trip)-[:INCLUDES]->(e)
         WITH e, t WHERE t IS NULL
         OPTIONAL MATCH (e)-[:REPLIES_TO]->(q:Event)
         WITH e, q ORDER BY e.t, e.seq
         RETURN e.eventId AS id, e.type AS type, e.createdAt AS createdAt,
                e.text AS text, e.lat AS lat, e.lon AS lon, e.s3Key AS s3Key,
                coalesce(q.eventId, e.replyTo) AS replyTo`,
        { types: [...PUBLISHED_EVENT_TYPES] },
      )
      return rows.map((row) => {
        const replyTo = str(row.replyTo)
        return {
          id: row.id as string,
          type: row.type as PublishedEventType,
          t: row.createdAt as string,
          text: str(row.text),
          lat: num(row.lat),
          lon: num(row.lon),
          s3Key: str(row.s3Key),
          ...(replyTo === null ? {} : { replyTo }),
        }
      })
    },
  }
}

/** Archive fallback: envelopes with tripId===null (same scan replay walks). */
export function createArchiveStraySource(reader: ArchiveReader): StraySource {
  return {
    async loadStrays() {
      return strayEventsFromEnvelopes(await readArchive(reader))
    },
  }
}

/** Graph first; any graph failure falls back to the archive (PRD §16.7 #5). */
export function createFallbackStraySource(
  primary: StraySource,
  fallback: StraySource,
  log?: Logger,
): StraySource {
  return {
    async loadStrays() {
      try {
        return await primary.loadStrays()
      } catch (err) {
        log?.warn('primary stray source failed — falling back to the S3 archive', { err })
        return fallback.loadStrays()
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Trip listers — every tripId, for the `--atlas` full rebuild
// ---------------------------------------------------------------------------

export interface TripLister {
  listTripIds(): Promise<string[]>
}

export function createGraphTripLister(graph: GraphClient): TripLister {
  return {
    async listTripIds() {
      const rows = await graph.read(
        'MATCH (t:Trip) RETURN t.tripId AS tripId ORDER BY t.tripId',
        {},
      )
      return rows.flatMap((row) => (typeof row.tripId === 'string' ? [row.tripId] : []))
    },
  }
}

/**
 * O(archive) like the archive trip source — fine at backfill cadence. A trip
 * with an archived `trip_delete` is left out.
 */
export function createArchiveTripLister(reader: ArchiveReader): TripLister {
  return {
    async listTripIds() {
      const ids = new Set<string>()
      const deleted = new Set<string>()
      for (const envelope of await readArchive(reader)) {
        if (envelope.tripId === null) continue
        ids.add(envelope.tripId)
        if (envelope.type === 'trip_delete') deleted.add(envelope.tripId)
      }
      return [...ids].filter((id) => !deleted.has(id)).sort()
    },
  }
}

/** Graph first; any graph failure falls back to the archive (PRD §16.7 #5). */
export function createFallbackTripLister(
  primary: TripLister,
  fallback: TripLister,
  log?: Logger,
): TripLister {
  return {
    async listTripIds() {
      try {
        return await primary.listTripIds()
      } catch (err) {
        log?.warn('primary trip lister failed — falling back to the S3 archive', { err })
        return fallback.listTripIds()
      }
    },
  }
}

/** Graph first; any graph failure falls back to the archive (PRD §16.7 #5). */
export function createFallbackTripSource(
  primary: TripSource,
  fallback: TripSource,
  log?: Logger,
): TripSource {
  return {
    async load(tripId) {
      try {
        return await primary.load(tripId)
      } catch (err) {
        log?.warn('primary trip source failed — falling back to the S3 archive', {
          tripId,
          err,
        })
        return fallback.load(tripId)
      }
    },
  }
}
