import {
  applyRevisions,
  deletedFixTimesIn,
  envelopeSchema,
  geoOf,
  holdsDeletedFix,
  stayWindowOf,
  type CanonicalType,
  type Envelope,
  type GraphClient,
  type Logger,
} from '@wos/shared'
import { byCapture, project, type TripRow } from './projection.js'
import { PUBLISHED_EVENT_TYPES, type PublishedEventType } from './schema.js'

/** What the overlay of edits and deletes (revisions.ts) needs of any event of a trip. */
export interface TripEvent {
  id: string
  type: CanonicalType
  /** epoch ms */
  t: number
  /** order of receipt, which decides between events of one moment */
  seq: string | null
}

/** A point of the route: an event with coordinates of its own. */
export interface TrackFix extends TripEvent {
  lat: number
  lon: number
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
  seq: string | null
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

/**
 * A trip, as the publisher needs it — provider-agnostic so the same core
 * publishes from the graph (primary) or straight from the S3 archive
 * (fallback): publishing never *requires* the graph to be up (PRD §9.2,
 * §16.7 #5).
 */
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
   * Set by a source that does not hold every stay of the trip. Flink's stays
   * are in the graph and not in the archive.
   */
  staysIncomplete?: boolean
  /**
   * Set on a snapshot of the fallback source that can lack events of the
   * primary: the primary did not answer (`createFallbackTripSource`), or a
   * comparison found such events (`createComparingTripSource`).
   */
  fromFallback?: boolean
  /**
   * Capture times, in epoch ms, of deleted events with coordinates that the
   * source has already left out of `track`. The archive source fills it.
   */
  deletedFixTimes?: number[]
  /** content events in (t, seq) order */
  events: SnapshotEvent[]
  /**
   * The events that are neither on the route nor content, such as sensor
   * readings and a `location` without coordinates, in (t, seq) order.
   */
  others: TripEvent[]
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

const PUBLISHED_TYPE_SET = new Set<string>(PUBLISHED_EVENT_TYPES)

// ---------------------------------------------------------------------------
// Graph source
// ---------------------------------------------------------------------------

const num = (v: unknown): number | null => (typeof v === 'number' ? v : null)
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)
/** An empty text is no text: the graph-writer stores none. */
const textOf = (v: unknown): string | null => str(v) || null
/** The text of the newest summary, whose events are in order of capture. */
export const summaryOf = (events: SnapshotEvent[]): string | null =>
  events.findLast((event) => event.type === 'trip_summary')?.text ?? null
/** The fields of `TripEvent` in a row of the graph. */
const tripEventOf = (row: Record<string, unknown>): TripEvent => ({
  id: row.id as string,
  type: row.type as CanonicalType,
  t: row.t as number,
  seq: str(row.seq),
})

/**
 * Cypher: puts the id of the question that the event in `e` answers in
 * `question`, null when no edge names one, and keeps the variables in `kept`.
 * A graph that holds the question twice gives the reply an edge to each.
 */
const withQuestion = (kept: string): string =>
  `OPTIONAL MATCH (e)-[:REPLIES_TO]->(q:Event)
         WITH ${kept}, min(q.eventId) AS question`

/**
 * Reads the projection the graph-writer maintains (PRD §6): route from the
 * trip's :Geo members, km from the writer-computed TRACK edge weights, content
 * events with coords from self or the AT anchor, and for a bot reply its
 * question, from REPLIES_TO or else the `replyTo` the reply node keeps. Graph
 * writes that overlapped can leave an event more edges than it should have. An
 * event with coordinates of its own keeps them and has no `anchorId`, and one
 * with two anchors takes the nearer in time.
 * Queries stay inside the openCypher common subset (aura + neptune).
 */
export function createGraphTripSource(graph: GraphClient): TripSource {
  return {
    async load(tripId) {
      const [trip] = await graph.read(
        `MATCH (t:Trip {tripId:$tripId})
         RETURN t.name AS name, t.startedAt AS startedAt, t.endedAt AS endedAt,
                t.status AS status, t.tz AS tz`,
        { tripId },
      )
      if (!trip) throw new TripNotFoundError(tripId)

      const trackRows = await graph.read(
        `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(g:Geo)
         WHERE NOT g:Stay
         WITH g ORDER BY g.t, g.seq
         RETURN g.eventId AS id, g.type AS type, g.t AS t, g.seq AS seq,
                g.lat AS lat, g.lon AS lon`,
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
         OPTIONAL MATCH (e)-[at:AT]->(g:Geo)
         WITH e, g, at.dtSec AS anchorSec ORDER BY anchorSec, g.t, g.eventId
         WITH e, head(collect(g)) AS g
         ${withQuestion('e, g')}
         WITH e, g, question ORDER BY e.t, e.seq
         RETURN e.eventId AS id, e.type AS type, e.createdAt AS createdAt,
                e.seq AS seq, e.text AS text, coalesce(e.lat, g.lat) AS lat,
                coalesce(e.lon, g.lon) AS lon,
                CASE WHEN e.lat IS NULL OR e.lon IS NULL THEN g.eventId END AS anchorId,
                e.s3Key AS s3Key, coalesce(question, e.replyTo) AS replyTo,
                e.transcript AS transcript`,
        { tripId, types: [...PUBLISHED_EVENT_TYPES] },
      )
      const otherRows = await graph.read(
        `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(e:Event)
         WHERE NOT e:Geo AND NOT e:Stay AND NOT e.type IN $types
         WITH e ORDER BY e.t, e.seq
         RETURN e.eventId AS id, e.type AS type, e.t AS t, e.seq AS seq`,
        { tripId, types: [...PUBLISHED_EVENT_TYPES] },
      )

      const endedAt = str(trip.endedAt)
      const status =
        trip.status === 'live' || trip.status === 'archived'
          ? trip.status
          : endedAt !== null
            ? 'archived'
            : 'live'
      const track = trackRows.map((row) => ({
        ...tripEventOf(row),
        lat: row.lat as number,
        lon: row.lon as number,
      }))
      const events = eventRows.map((row) => ({
        id: row.id as string,
        type: row.type as PublishedEventType,
        t: row.createdAt as string,
        seq: str(row.seq),
        text: textOf(row.text),
        lat: num(row.lat),
        lon: num(row.lon),
        anchorId: str(row.anchorId),
        s3Key: str(row.s3Key),
        replyTo: str(row.replyTo),
        transcript: str(row.transcript),
      }))
      const others = otherRows.map(tripEventOf)
      // content with coordinates of its own is on the route as well
      const ids = new Set([...track, ...events, ...others].map(({ id }) => id))

      return {
        tripId,
        name: str(trip.name),
        startedAt: str(trip.startedAt),
        endedAt,
        summary: summaryOf(events),
        status,
        tzOffsetMin: num(trip.tz),
        track,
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
        events,
        others,
        totalEvents: ids.size + stayRows.length,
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

/** When an event was captured, and its order of receipt. */
const captureOf = (env: Envelope) => ({ t: Date.parse(env.createdAt), seq: env.seq ?? null })

const inOrder = (envelopes: Envelope[]): Envelope[] =>
  [...envelopes].sort((a, b) => byCapture(captureOf(a), captureOf(b)))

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

/** The app's transcript of a voice note or video, kept as the graph-writer keeps it. */
function transcriptOf(env: Envelope): string | null {
  const transcript = env.meta.transcript
  return (env.type === 'audio' || env.type === 'video') &&
    typeof transcript === 'string' &&
    transcript !== ''
    ? transcript
    : null
}

const rowOf = (env: Envelope): TripRow => {
  const event = { id: env.eventId, type: env.type, ...captureOf(env) }
  const place = geoOf(env)
  if (!PUBLISHED_TYPE_SET.has(env.type)) return { ...event, place }
  return {
    ...event,
    place,
    shown: {
      id: env.eventId,
      type: env.type as PublishedEventType,
      t: env.createdAt,
      seq: event.seq,
      text: textOf(env.text),
      s3Key: str(env.meta.s3Key),
      replyTo: env.type === 'bot_reply' ? str(env.meta.replyTo) : null,
      transcript: transcriptOf(env),
    },
  }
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
  const envelopes = inOrder(
    applyRevisions(inTrip).filter(
      (env) => env.type !== 'stay' || !holdsDeletedFix(stayWindowOf(env), fixTimes),
    ),
  )
  if (envelopes.length === 0) throw new TripNotFoundError(tripId)

  const start = envelopes.find((env) => env.type === 'trip_start')
  const end = envelopes.find((env) => env.type === 'trip_end')
  const projection = project(envelopes.filter((env) => env.type !== 'stay').map(rowOf))

  return {
    tripId,
    name: start?.text ?? null,
    startedAt: start?.createdAt ?? null,
    endedAt: end?.createdAt ?? null,
    summary: summaryOf(projection.events),
    status: end ? 'archived' : 'live',
    tzOffsetMin: start?.tzOffsetMin ?? envelopes[0]!.tzOffsetMin,
    ...projection,
    stays: envelopes.flatMap((env) => (env.type === 'stay' ? (stayOf(env) ?? []) : [])),
    deletedFixTimes: fixTimes,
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
      const snapshot = buildSnapshotFromEnvelopes(tripId, await readArchive(reader))
      return { ...snapshot, staysIncomplete: true }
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
  seq: string | null
  text: string | null
  lat: number | null
  lon: number | null
  s3Key: string | null
  /** the question a bot reply answers, so that a delete of the question removes the reply (revisions.ts) */
  replyTo?: string
}

export interface LoadedStrays {
  strays: StrayEvent[]
  /** As in `TripSnapshot`. */
  fromFallback?: boolean
}

export interface StraySource {
  loadStrays(): Promise<LoadedStrays>
}

/**
 * Envelopes → stray rows: tripId===null AND whitelisted type only. Strays
 * have no AT anchors (they live outside every trip's spines, graph-writer
 * writer.ts), so coordinates come from the event itself or nowhere.
 */
export function strayEventsFromEnvelopes(all: Envelope[]): StrayEvent[] {
  // Synthetic (smoke) events are `meta.smoke:true` — never publish them,
  // so `publish --from-archive` also excludes any leaked post-deploy smoke.
  const strays = applyRevisions(all).filter(
    (env) => env.tripId === null && env.meta.smoke !== true && PUBLISHED_TYPE_SET.has(env.type),
  )
  return inOrder(strays).map((env) => {
    const geo = geoOf(env)
    const replyTo = env.type === 'bot_reply' ? str(env.meta.replyTo) : null
    return {
      id: env.eventId,
      type: env.type as PublishedEventType,
      t: env.createdAt,
      seq: env.seq ?? null,
      text: textOf(env.text),
      lat: geo?.lat ?? null,
      lon: geo?.lon ?? null,
      s3Key: str(env.meta.s3Key),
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
         ${withQuestion('e')}
         WITH e, question ORDER BY e.t, e.seq
         RETURN e.eventId AS id, e.type AS type, e.createdAt AS createdAt,
                e.seq AS seq, e.text AS text, e.lat AS lat, e.lon AS lon, e.s3Key AS s3Key,
                coalesce(question, e.replyTo) AS replyTo`,
        { types: [...PUBLISHED_EVENT_TYPES] },
      )
      const strays = rows.map((row) => {
        const replyTo = str(row.replyTo)
        return {
          id: row.id as string,
          type: row.type as PublishedEventType,
          t: row.createdAt as string,
          seq: str(row.seq),
          text: textOf(row.text),
          lat: num(row.lat),
          lon: num(row.lon),
          s3Key: str(row.s3Key),
          ...(replyTo === null ? {} : { replyTo }),
        }
      })
      return { strays }
    },
  }
}

/** Archive fallback: envelopes with tripId===null (same scan replay walks). */
export function createArchiveStraySource(reader: ArchiveReader): StraySource {
  return {
    async loadStrays() {
      return { strays: strayEventsFromEnvelopes(await readArchive(reader)) }
    },
  }
}

/**
 * Graph first; any graph failure falls back to the archive (PRD §16.7 #5), and
 * the result then has `fromFallback`.
 */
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
        return { ...(await fallback.loadStrays()), fromFallback: true }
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

/**
 * Graph first; any graph failure falls back to the archive (PRD §16.7 #5). The
 * snapshot then has `fromFallback`, unless the graph answered that it has no
 * such trip. The archive is not behind such a graph, which is new or was
 * paused while the trip was captured.
 */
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
        const snapshot = await fallback.load(tripId)
        return err instanceof TripNotFoundError ? snapshot : { ...snapshot, fromFallback: true }
      }
    },
  }
}
