import {
  envelopeSchema,
  geoOf,
  haversineMeters,
  isTestEvent,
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
  s3Key: string | null
  replyTo: string | null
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
 * events with coords from self or the AT anchor, REPLIES_TO for bot threads.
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

      // `WHERE NOT coalesce(e.test, false)` excludes CI/deploy smoke and
      // integration-test events (graph-writer stamps `test: true`) from every
      // published surface — the graph-path twin of the archive-path
      // isTestEvent filter (§9.2). Test events stay in the graph and archive
      // (rebuildable, get_event-able); they just never publish.
      const trackRows = await graph.read(
        `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(g:Geo)
         WHERE NOT g:Stay AND NOT coalesce(g.test, false)
         WITH g ORDER BY g.t, g.seq
         RETURN g.lat AS lat, g.lon AS lon, g.t AS t`,
        { tripId },
      )
      const [meters] = await graph.read(
        `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(a:Geo)-[r:TRACK]->(b:Geo)
         WHERE NOT coalesce(a.test, false) AND NOT coalesce(b.test, false)
         RETURN coalesce(sum(r.meters), 0.0) AS meters`,
        { tripId },
      )
      const stayRows = await graph.read(
        `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(s:Stay)
         WHERE NOT coalesce(s.test, false)
         WITH s ORDER BY s.t
         RETURN s.lat AS lat, s.lon AS lon, s.createdAt AS createdAt,
                s.durationMin AS durationMin`,
        { tripId },
      )
      const eventRows = await graph.read(
        `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(e:Event)
         WHERE e.type IN $types AND NOT coalesce(e.test, false)
         OPTIONAL MATCH (e)-[:AT]->(g:Geo)
         OPTIONAL MATCH (e)-[:REPLIES_TO]->(q:Event)
         WITH e, g, q ORDER BY e.t, e.seq
         RETURN e.eventId AS id, e.type AS type, e.createdAt AS createdAt,
                e.text AS text, coalesce(e.lat, g.lat) AS lat,
                coalesce(e.lon, g.lon) AS lon, e.s3Key AS s3Key,
                q.eventId AS replyTo`,
        { tripId, types: [...PUBLISHED_EVENT_TYPES] },
      )
      const [count] = await graph.read(
        `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(e:Event)
         WHERE NOT coalesce(e.test, false)
         RETURN count(e) AS n`,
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
          lat: row.lat as number,
          lon: row.lon as number,
          t: row.t as number,
        })),
        trackMeters: (meters?.meters as number | undefined) ?? 0,
        stays: stayRows.map((row) => {
          const start = row.createdAt as string
          const durationMin = num(row.durationMin) ?? 0
          return {
            lat: row.lat as number,
            lon: row.lon as number,
            start,
            end: new Date(Date.parse(start) + durationMin * 60_000).toISOString(),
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
          s3Key: str(row.s3Key),
          replyTo: str(row.replyTo),
        })),
        totalEvents: (count?.n as number | undefined) ?? 0,
      }
    },
  }
}

// ---------------------------------------------------------------------------
// S3-archive source
// ---------------------------------------------------------------------------

/** The archive as the source needs it — S3 in production, in-memory in tests. */
export interface ArchiveReader {
  /** keys of `events/…/event.json` objects */
  listEventKeys(): AsyncIterable<string>
  get(key: string): Promise<string>
}

const seqOf = (env: Envelope): string => env.seq ?? ''

/**
 * Rebuild the snapshot from raw envelopes — the same projection rules the
 * graph-writer applies (TRACK = Geo events minus stays, AT = nearest fix
 * within 15 min), recomputed here so the S3 archive alone can publish a trip.
 * Exported for the live-publisher's tests.
 */
export function buildSnapshotFromEnvelopes(
  tripId: string,
  all: Envelope[],
): TripSnapshot {
  const envelopes = all
    // Withhold CI/deploy smoke + integration-test artifacts from every
    // published surface (§9.2) — the archive-path twin of the graph query's
    // `WHERE NOT coalesce(e.test, false)`. They stay in the archive (this is a
    // read-time filter, not a write-time drop), so `just replay` and get_event
    // still see them; they just never publish.
    .filter((env) => env.tripId === tripId && !isTestEvent(env))
    .sort((a, b) => {
      const dt = Date.parse(a.createdAt) - Date.parse(b.createdAt)
      return dt !== 0 ? dt : seqOf(a) < seqOf(b) ? -1 : seqOf(a) > seqOf(b) ? 1 : 0
    })
  if (envelopes.length === 0) throw new TripNotFoundError(tripId)

  const track: TrackFix[] = []
  const stays: SnapshotStay[] = []
  let trackMeters = 0
  for (const env of envelopes) {
    const geo = geoOf(env)
    if (!geo) continue
    if (env.type === 'stay') {
      const durationMin = typeof env.meta.durationMin === 'number' ? env.meta.durationMin : 0
      stays.push({
        lat: geo.lat,
        lon: geo.lon,
        start: env.createdAt,
        end: new Date(Date.parse(env.createdAt) + durationMin * 60_000).toISOString(),
        durationMin,
      })
      continue
    }
    const previous = track.at(-1)
    if (previous) {
      trackMeters += haversineMeters(previous.lat, previous.lon, geo.lat, geo.lon)
    }
    track.push({ lat: geo.lat, lon: geo.lon, t: Date.parse(env.createdAt) })
  }

  const anchorFor = (t: number): TrackFix | undefined => {
    let best: TrackFix | undefined
    for (const fix of track) {
      const dt = Math.abs(fix.t - t)
      if (dt > AT_WINDOW_MS) continue
      // deterministic tie-break mirrors the writer: nearest, then earlier
      if (!best || dt < Math.abs(best.t - t)) best = fix
    }
    return best
  }

  const events: SnapshotEvent[] = envelopes
    .filter((env) => PUBLISHED_TYPE_SET.has(env.type))
    .map((env) => {
      const geo = geoOf(env)
      const anchor = geo ?? anchorFor(Date.parse(env.createdAt)) ?? null
      return {
        id: env.eventId,
        type: env.type as PublishedEventType,
        t: env.createdAt,
        text: env.text,
        lat: anchor?.lat ?? null,
        lon: anchor?.lon ?? null,
        s3Key: typeof env.meta.s3Key === 'string' ? env.meta.s3Key : null,
        replyTo:
          env.type === 'bot_reply' && typeof env.meta.replyTo === 'string'
            ? env.meta.replyTo
            : null,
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
      const envelopes: Envelope[] = []
      for await (const key of reader.listEventKeys()) {
        const envelope = envelopeSchema.parse(JSON.parse(await reader.get(key)))
        if (envelope.tripId === tripId) envelopes.push(envelope)
      }
      return buildSnapshotFromEnvelopes(tripId, envelopes)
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
  return all
    // isTestEvent excludes the untripped smoke notes + their @bot replies that
    // resurface on any archive-sourced atlas rebuild (they cleaned up the
    // ledger/graph but never the permanent archive). The graph stray query
    // does the same with `WHERE NOT coalesce(e.test, false)`.
    .filter(
      (env) => env.tripId === null && PUBLISHED_TYPE_SET.has(env.type) && !isTestEvent(env),
    )
    .sort((a, b) => {
      const dt = Date.parse(a.createdAt) - Date.parse(b.createdAt)
      return dt !== 0 ? dt : seqOf(a) < seqOf(b) ? -1 : seqOf(a) > seqOf(b) ? 1 : 0
    })
    .map((env) => {
      const geo = geoOf(env)
      return {
        id: env.eventId,
        type: env.type as PublishedEventType,
        t: env.createdAt,
        text: env.text,
        lat: geo?.lat ?? null,
        lon: geo?.lon ?? null,
        s3Key: typeof env.meta.s3Key === 'string' ? env.meta.s3Key : null,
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
        `MATCH (e:Event)
         WHERE e.type IN $types AND NOT coalesce(e.test, false)
         OPTIONAL MATCH (t:Trip)-[:INCLUDES]->(e)
         WITH e, t WHERE t IS NULL
         WITH e ORDER BY e.t, e.seq
         RETURN e.eventId AS id, e.type AS type, e.createdAt AS createdAt,
                e.text AS text, e.lat AS lat, e.lon AS lon, e.s3Key AS s3Key`,
        { types: [...PUBLISHED_EVENT_TYPES] },
      )
      return rows.map((row) => ({
        id: row.id as string,
        type: row.type as PublishedEventType,
        t: row.createdAt as string,
        text: str(row.text),
        lat: num(row.lat),
        lon: num(row.lon),
        s3Key: str(row.s3Key),
      }))
    },
  }
}

/** Archive fallback: envelopes with tripId===null (same scan replay walks). */
export function createArchiveStraySource(reader: ArchiveReader): StraySource {
  return {
    async loadStrays() {
      const envelopes: Envelope[] = []
      for await (const key of reader.listEventKeys()) {
        envelopes.push(envelopeSchema.parse(JSON.parse(await reader.get(key))))
      }
      return strayEventsFromEnvelopes(envelopes)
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

/** O(archive) like the archive trip source — fine at backfill cadence. */
export function createArchiveTripLister(reader: ArchiveReader): TripLister {
  return {
    async listTripIds() {
      const ids = new Set<string>()
      for await (const key of reader.listEventKeys()) {
        const envelope = envelopeSchema.parse(JSON.parse(await reader.get(key)))
        if (envelope.tripId !== null) ids.add(envelope.tripId)
      }
      return [...ids].sort()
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
