import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult, GetPromptResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import {
  createLogger,
  haversineMeters,
  PUBLISHED_EVENT_TYPES,
  STAY_ZONE_MARGIN_M,
  type GraphClient,
  type Logger,
  type PrivacyZone,
} from '@wos/shared'
import { guardCypher, timedRead } from './cypher-guard.js'
import {
  collectDeletedEventValues,
  collectHiddenTripValues,
  collectSyntheticValues,
  dropHiddenTripRows,
  dropRowsWithHiddenValues,
  scrubLineStringCoords,
  scrubRows,
  type HiddenTripValues,
} from './scrub.js'
import { GRAPH_SCHEMA_MD, QUERY_GRAPH_NOTES_MD } from './schema-resource.js'
import { PROMPTS } from './prompts.js'
import type { Presigner } from './presign.js'
import type { ZoneSource } from './zones.js'
import type { HiddenTripSource } from './hiddenTrips.js'
import { isFix, type DeletedEventSource, type DeletedNode } from './deletedEvents.js'
import { isStray, isStrayCypher, isStrayLabelCypher, strayView } from './strays.js'

/**
 * Access tiers. `public` (anonymous, behind the WOS_MCP_PUBLIC flag) and
 * `friend` (tokened — the trusted tier) have identical read powers; `owner`
 * additionally gets `query_graph`, presigned URLs for non-image attachments,
 * held trips and every event outside the trips. The §7.3 privacy scrub applies
 * to every tier alike.
 */
export type WosRole = 'owner' | 'friend' | 'public'

export interface WosMcpDeps {
  /** Read-only by construction: GraphClient.read runs inside executeRead (aura). */
  graph: Pick<GraphClient, 'read'>
  zones: ZoneSource
  /**
   * Takedown overlay (UNPUBLISH plan): the tripIds this caller may not see —
   * trips hidden via `DELETE /v1/trips/{tripId}` and trips removed by
   * `trip_delete` for every tier, and for every tier but the owner trips held
   * until they end (§9.3) and trips the ledger scan has no STATE row for
   * (`hiddenTripsFor`). They must be indistinguishable from trips that never
   * existed, on every tool. For every tier but the owner, a source without
   * `visible()` withholds every trip.
   */
  hiddenTrips: HiddenTripSource
  /**
   * The nodes the graph still holds although the ledger has their delete, the
   * same for every tier. Each tool answers as if the graph had lost them:
   * their ids are the `$gone` of every query that reads events.
   */
  deletedEvents: DeletedEventSource
  presign: Presigner
  log?: Logger
  /**
   * Caller's tier. Non-owners only get presigned URLs for image
   * attachments: raw video/audio ride the pipeline un-re-encoded, so their
   * embedded metadata (QuickTime GPS atoms, device make/model) was never
   * stripped. Defaults to the least-privileged tier.
   */
  role?: WosRole
}

type Row = Record<string, unknown>

const ok = (payload: unknown): CallToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
})

const fail = (message: string): CallToolResult => ({
  content: [{ type: 'text', text: message }],
  isError: true,
})

const userMessage = (text: string): GetPromptResult => ({
  messages: [{ role: 'user', content: { type: 'text', text } }],
})

/** At most `maxPoints` (2 or more) of the points, evenly spaced, the first and the last among them. */
export function decimate<T>(points: T[], maxPoints: number): T[] {
  if (points.length <= maxPoints) return points
  const step = (points.length - 1) / (maxPoints - 1)
  return Array.from({ length: maxPoints }, (_, i) => points[Math.round(i * step)]!)
}

const idsOf = (nodes: readonly DeletedNode[]): string[] => nodes.map((node) => node.eventId)

/**
 * Cypher: the caller may see the trip whose id is in `trip`. Takes the
 * parameters of `shownParams`, as does `nodeShown`.
 */
const tripShown = (trip: string): string =>
  `(${trip} IS NOT NULL AND NOT ${trip} IN $hidden AND ($visible IS NULL OR ${trip} IN $visible))`

/**
 * Cypher: the caller may see the node in `node`, whose trip's id is in
 * `trip`. Of the events outside every trip, `trip` null, the owner sees all,
 * and every other tier the strays.
 */
const nodeShown = (node: string, trip: string): string =>
  `(${tripShown(trip)}
     OR (${trip} IS NULL AND ($strayTypes IS NULL OR ${isStrayCypher(node)})))`

/**
 * Cypher: puts the fix that the event in `e` is anchored to in `g`, null when
 * there is none, and keeps the variables in `kept`. A deleted fix is no
 * anchor. Of several, which graph writes that overlapped can leave, the
 * nearest in time counts.
 */
const withAnchor = (kept: string): string =>
  `OPTIONAL MATCH (e)-[at:AT]->(g:Geo) WHERE NOT g.eventId IN $gone
   WITH ${kept}, g, at.dtSec AS anchorSec ORDER BY anchorSec
   WITH ${kept}, head(collect(g)) AS g`

/** The fixes of a trip in order. */
const ROUTE_CYPHER = `MATCH (:Trip {tripId:$tripId})-[:INCLUDES]->(g:Geo)
   WHERE NOT g:Stay AND NOT g.eventId IN $gone
   WITH g ORDER BY g.t, g.seq
   RETURN g.lat AS lat, g.lon AS lon`

/**
 * Stands in for the `seq` of an event without one, such as a stay. It sorts
 * after every ULID, as null does in Cypher.
 */
const NO_SEQ = '~'

/**
 * The sort keys of a timeline, for the event in `e`. Only the id is unique:
 * events share times, and several of one time can lack a `seq`.
 */
const TIMELINE_ORDER = `e.t, coalesce(e.seq, '${NO_SEQ}'), e.eventId`

/** Timeline cursor, opaque to clients: the sort keys of a page's last event. */
const cursorOf = ({ t, seq, eventId }: Row): string =>
  `${t as number}|${(seq as string) || NO_SEQ}|${eventId as string}`

/** The parameters that start a page after a cursor, or null when the cursor is not one of `cursorOf`. */
const pageAfter = (cursor: string | undefined) => {
  if (cursor === undefined) return { afterT: null, afterSeq: null, afterId: null }
  const [, t, afterSeq, afterId] = /^(-?\d+)\|([^|]+)\|([^|]+)$/.exec(cursor) ?? []
  return t === undefined ? null : { afterT: Number(t), afterSeq, afterId }
}

/**
 * Transport-agnostic server factory (PRD §7): the seven tools every tier
 * gets, `query_graph` for the owner, the graph://schema + graph://stats
 * resources, and the §12 prompt book. Stateless transports create one of
 * these per request. Every tool output passes through the §7.3 scrub.
 */
export function createWosMcpServer(deps: WosMcpDeps): McpServer {
  const log = deps.log ?? createLogger('mcp')
  const isOwner = deps.role === 'owner'
  const server = new McpServer(
    { name: 'wandering-os', version: '0.1.0' },
    {
      instructions:
        "Mike's field data: trips, GPS track, photos, notes, dwells — a knowledge graph over " +
        'everything he captures while wandering. Start with list_trips' +
        (isOwner ? '; read graph://schema before using query_graph.' : '.'),
    },
  )

  const read = timedRead(deps.graph)

  /**
   * The one exit door: rows leave tools only through the §7.3 scrub — zone +
   * device-metadata filtering, then the hidden-trip drop (takedown overlay).
   */
  const scrubbed = async <T>(rows: T[], marginM?: number): Promise<T[]> => {
    const [zones, hidden] = await Promise.all([deps.zones.load(), deps.hiddenTrips.load()])
    return dropHiddenTripRows(scrubRows(rows, zones, marginM), hidden)
  }

  /**
   * The only trips the caller may see, or undefined when the caller may see
   * every trip the ledger does not withhold. For every role but `owner`, an
   * absent role included, the list is empty, which withholds every trip, when
   * `hiddenTrips` has no `visible()` or it resolves to anything but a Set.
   * That case logs a warning.
   */
  const visibleTrips = async (): Promise<Set<string> | undefined> => {
    const list = await deps.hiddenTrips.visible?.()
    if (list instanceof Set) return list
    if (isOwner) return undefined
    log.warn('no visible-trip list; every trip withheld', { role: deps.role ?? 'none' })
    return new Set<string>()
  }

  /**
   * What the caller may see of the trips: `hidden` holds the ids the ledger
   * withholds, and `visible` the only trips the caller may see. `hides`
   * applies both to one trip.
   */
  const tripAccess = async () => {
    const [hidden, visible] = await Promise.all([deps.hiddenTrips.load(), visibleTrips()])
    return {
      hidden,
      visible,
      hides: (tripId: string): boolean =>
        hidden.has(tripId) || (visible !== undefined && !visible.has(tripId)),
    }
  }

  const isHidden = async (tripId: string): Promise<boolean> => (await tripAccess()).hides(tripId)

  /** What the caller may see, for a query that reads across trips. */
  const shownParams = async () => {
    const { hidden, visible } = await tripAccess()
    return {
      hidden: [...hidden],
      visible: visible ? [...visible] : null,
      strayTypes: isOwner ? null : [...PUBLISHED_EVENT_TYPES],
    }
  }

  const goneIds = async (): Promise<string[]> => idsOf(await deps.deletedEvents.load())

  /**
   * The identifying values that the graph holds of the withheld trips: their
   * own properties, and those of their events, stays and days. A failed read
   * fails the call, as when the ids cannot be loaded (§7.3).
   */
  const withheldTripValues = async (): Promise<HiddenTripValues> => {
    const hidden = await deps.hiddenTrips.load()
    const subgraph =
      hidden.size === 0
        ? []
        : await read(
            `MATCH (t:Trip) WHERE t.tripId IN $hidden
             OPTIONAL MATCH (t)-[:INCLUDES]->(n)
             WITH t, collect(properties(n)) AS nodes
             OPTIONAL MATCH (t)-[:COVERS]->(d:Day)
             RETURN properties(t) AS trip, nodes, collect(properties(d)) AS days`,
            { hidden: [...hidden] },
          )
    return collectHiddenTripValues(subgraph)
  }

  /**
   * A trip's distance. `TRACK` leads through a deleted fix until the
   * graph-writer removes it and joins its neighbors, so a trip with such a fix
   * is measured along the fixes that remain.
   */
  const kmOf = async (tripId: string, stored: number, gone: readonly DeletedNode[]): Promise<number> => {
    if (!gone.some((node) => node.tripId === tripId && isFix(node))) return stored
    const fixes = (await read(ROUTE_CYPHER, { tripId, gone: idsOf(gone) })) as { lat: number; lon: number }[]
    const meters = fixes.reduce((sum, fix, i) => {
      const previous = fixes[i - 1]
      return previous ? sum + haversineMeters(previous.lat, previous.lon, fix.lat, fix.lon) : sum
    }, 0)
    return meters / 1000
  }

  /**
   * A trip's summary. The trip keeps the text of its newest `trip_summary`
   * until the graph-writer removes that event, so a trip with a deleted one
   * takes the newest that remains.
   */
  const summaryOf = async (tripId: string, stored: unknown, gone: readonly DeletedNode[]): Promise<unknown> => {
    const deleted = gone.some((node) => node.tripId === tripId && node.properties.type === 'trip_summary')
    if (!deleted) return stored
    const [newest] = await read(
      `MATCH (:Trip {tripId:$tripId})-[:INCLUDES]->(e:Event {type:'trip_summary'})
       WHERE NOT e.eventId IN $gone
       RETURN e.text AS text ORDER BY e.t DESC, e.seq DESC LIMIT 1`,
      { tripId, gone: idsOf(gone) },
    )
    return newest ? (newest.text ?? '') : null
  }

  const guardTool =
    <A>(name: string, fn: (args: A) => Promise<CallToolResult>) =>
    async (args: A): Promise<CallToolResult> => {
      try {
        return await fn(args)
      } catch (err) {
        log.error('tool failed', { tool: name, err })
        return fail(err instanceof Error ? err.message : 'internal error')
      }
    }

  // ---------------------------------------------------------------- tools

  server.registerTool(
    'list_trips',
    {
      title: 'List trips',
      description:
        'All trips: name, dates, event count, distance in km (sum of TRACK meters), and ' +
        'status — "live" means the trip is happening right now.',
      inputSchema: {},
    },
    guardTool('list_trips', async () => {
      const gone = await deps.deletedEvents.load()
      const rows = await read(
        `MATCH (t:Trip)
         OPTIONAL MATCH (t)-[:INCLUDES]->(e:Event) WHERE NOT e.eventId IN $gone
         WITH t, count(e) AS eventCount
         OPTIONAL MATCH (t)-[:INCLUDES]->(:Geo)-[tr:TRACK]->(:Geo)
         WITH t, eventCount, sum(tr.meters) AS meters
         RETURN t.tripId AS tripId, t.name AS name, t.startedAt AS startedAt,
                t.endedAt AS endedAt, t.status AS status, eventCount,
                meters / 1000.0 AS km
         ORDER BY t.startedAt`,
        { gone: idsOf(gone) },
      )
      const { hides } = await tripAccess()
      const trips = await Promise.all(
        rows
          .filter((row) => !hides(row.tripId as string))
          .map(async (row) => ({ ...row, km: await kmOf(row.tripId as string, row.km as number, gone) })),
      )
      return ok({ trips: await scrubbed(trips) })
    }),
  )

  server.registerTool(
    'get_trip',
    {
      title: 'Trip detail',
      description: 'Metadata + summary + per-label stats + days for one trip.',
      inputSchema: { tripId: z.string().describe('Trip id from list_trips') },
    },
    guardTool('get_trip', async ({ tripId }: { tripId: string }) => {
      const notFound = (): CallToolResult => fail(`no trip with tripId ${tripId} — try list_trips`)
      // Hidden trips answer byte-identically to unknown ones — no existence
      // leak, and no graph read that could differ in timing or shape.
      if (await isHidden(tripId)) return notFound()
      const gone = await deps.deletedEvents.load()
      const params = { tripId, gone: idsOf(gone) }
      const [trip] = await read(
        `MATCH (t:Trip {tripId:$tripId})
         RETURN t.tripId AS tripId, t.name AS name, t.startedAt AS startedAt,
                t.endedAt AS endedAt, t.status AS status, t.summary AS summary, t.tz AS tz`,
        { tripId },
      )
      if (!trip) return notFound()
      const labels = await read(
        `MATCH (:Trip {tripId:$tripId})-[:INCLUDES]->(e:Event)
         WHERE NOT e.eventId IN $gone
         UNWIND labels(e) AS label
         WITH label, count(*) AS count WHERE label <> 'Event'
         RETURN label, count ORDER BY count DESC`,
        params,
      )
      // A day goes with its last event, so one that holds deleted events only is left out.
      const days = await read(
        `MATCH (:Trip {tripId:$tripId})-[:COVERS]->(d:Day)
         OPTIONAL MATCH (e:Event)-[:ON]->(d)
         WITH d, count(e) AS stored, count(CASE WHEN e.eventId IN $gone THEN null ELSE e END) AS events
         WHERE stored = 0 OR events > 0
         RETURN d.date AS date, events ORDER BY date`,
        params,
      )
      const [track] = await read(
        `MATCH (:Trip {tripId:$tripId})-[:INCLUDES]->(:Geo)-[tr:TRACK]->(:Geo)
         RETURN sum(tr.meters) / 1000.0 AS km`,
        { tripId },
      )
      const [payload] = await scrubbed([
        {
          ...trip,
          summary: await summaryOf(tripId, trip.summary, gone),
          km: await kmOf(tripId, (track?.km as number | undefined) ?? 0, gone),
          labelCounts: labels,
          days,
        },
      ])
      return ok(payload ?? {})
    }),
  )

  server.registerTool(
    'get_route',
    {
      title: 'Trip route',
      description:
        'The trip track as a GeoJSON LineString Feature, evenly thinned to at most maxPoints ' +
        'with its first and last point (segments inside privacy zones are elided — gaps are deliberate).',
      inputSchema: {
        tripId: z.string(),
        maxPoints: z.number().int().min(2).max(10_000).default(500),
      },
    },
    guardTool('get_route', async ({ tripId, maxPoints }: { tripId: string; maxPoints: number }) => {
      // Hidden = the same empty Feature an unknown tripId produces (no leak).
      const rows = (await isHidden(tripId))
        ? []
        : await read(ROUTE_CYPHER, { tripId, gone: await goneIds() })
      const zones = await deps.zones.load()
      const all = rows.map((row): [number, number] => [row.lon as number, row.lat as number])
      const outside = scrubLineStringCoords(all, zones) // scrub first (§7.3c), decimate second
      const coordinates = decimate(outside, maxPoints)
      return ok({
        type: 'Feature',
        properties: { tripId, totalPoints: rows.length, returnedPoints: coordinates.length },
        geometry: { type: 'LineString', coordinates },
      })
    }),
  )

  server.registerTool(
    'get_timeline',
    {
      title: 'Trip timeline',
      description:
        'Ordered events (by capture time, receipt-ULID tie-break) with coordinates — their own ' +
        'or via their AT anchor. Paginate with the returned nextCursor.',
      inputSchema: {
        tripId: z.string(),
        types: z.array(z.string()).optional().describe('Filter to event types, e.g. ["photo","note"]'),
        cursor: z.string().optional().describe('Opaque cursor from a previous page'),
        limit: z.number().int().min(1).max(200).default(50),
      },
    },
    guardTool(
      'get_timeline',
      async ({ tripId, types, cursor, limit }: { tripId: string; types?: string[]; cursor?: string; limit: number }) => {
        const after = pageAfter(cursor)
        if (!after) {
          return fail(
            'invalid cursor — pass the nextCursor value from the previous page, or leave it out to ' +
              'start from the first event',
          )
        }
        // Hidden = the same empty page an unknown tripId produces (no leak).
        const rows = (await isHidden(tripId))
          ? []
          : await read(
              // NOT e:Synthetic — post-deploy smoke nodes never surface on a
              // friend-facing timeline (openCypher common subset).
              `MATCH (:Trip {tripId:$tripId})-[:INCLUDES]->(e:Event)
               WHERE ($types IS NULL OR e.type IN $types)
                 AND NOT e:Synthetic AND NOT e.eventId IN $gone
               WITH e, coalesce(e.seq, '${NO_SEQ}') AS seq
               WHERE $afterT IS NULL OR e.t > $afterT OR (e.t = $afterT
                 AND (seq > $afterSeq OR (seq = $afterSeq AND e.eventId > $afterId)))
               WITH e ORDER BY ${TIMELINE_ORDER} LIMIT ${limit}
               ${withAnchor('e')} ORDER BY ${TIMELINE_ORDER}
               RETURN e.eventId AS eventId, e.type AS type, e.createdAt AS createdAt,
                      e.text AS text, coalesce(e.lat, g.lat) AS lat, coalesce(e.lon, g.lon) AS lon,
                      e.t AS t, coalesce(e.seq, '') AS seq`,
              {
                tripId,
                types: types ?? null,
                ...after,
                gone: await goneIds(),
              },
            )
        const last = rows[rows.length - 1]
        const nextCursor = rows.length === limit && last ? cursorOf(last) : null
        return ok({ events: await scrubbed(rows), nextCursor })
      },
    ),
  )

  server.registerTool(
    'get_stays',
    {
      title: 'Trip dwells',
      description:
        'Detected dwells (stays) of a trip, longest first, with duration and the count of ' +
        'events captured inside each dwell window.',
      inputSchema: { tripId: z.string() },
    },
    guardTool('get_stays', async ({ tripId }: { tripId: string }) => {
      // Hidden = the same empty list an unknown tripId produces (no leak).
      const rows = (await isHidden(tripId))
        ? []
        : await read(
            `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(s:Stay)
             WHERE NOT s.eventId IN $gone
             OPTIONAL MATCH (t)-[:INCLUDES]->(e:Event)
             WHERE NOT e:Stay AND NOT e.eventId IN $gone AND e.t >= s.t
               AND e.t <= coalesce(s.endT, s.t + coalesce(s.durationMin, 0) * 60000)
             WITH s, count(e) AS nearbyEvents
             RETURN s.eventId AS eventId, s.lat AS lat, s.lon AS lon,
                    s.createdAt AS startedAt, s.durationMin AS durationMin,
                    s.text AS text, nearbyEvents
             ORDER BY durationMin DESC`,
            { tripId, gone: await goneIds() },
          )
      return ok({ stays: await scrubbed(rows, STAY_ZONE_MARGIN_M) })
    }),
  )

  server.registerTool(
    'get_event',
    {
      title: 'Event detail',
      description:
        'The full event node (labels + properties, plus its AT-anchor coordinates when it has ' +
        'no own fix). Events with an attachment include a presigned URL valid for 15 minutes.' +
        (isOwner
          ? ''
          : ' Of an event outside every trip: its type, time, place and the start of its text.'),
      inputSchema: { eventId: z.string() },
    },
    guardTool('get_event', async ({ eventId }: { eventId: string }) => {
      const [row] = await read(
        `MATCH (e:Event {eventId:$eventId}) WHERE NOT e.eventId IN $gone
         ${withAnchor('e')}
         OPTIONAL MATCH (tp:Trip)-[:INCLUDES]->(e)
         RETURN properties(e) AS event, labels(e) AS labels, g.lat AS atLat, g.lon AS atLon,
                tp.tripId AS tripId`,
        { eventId, gone: await goneIds() },
      )
      const missing = fail(`no event ${eventId} is available`)
      if (!row) return missing
      const node = row.event as Row
      const outsideTrips = typeof row.tripId !== 'string'
      // Events of a hidden trip are indistinguishable from missing ones
      // (takedown overlay — same wording as a genuinely unknown eventId), and
      // so are events outside every trip that the homepage leaves out.
      if (outsideTrips) {
        if (!isOwner && !isStray(node, row.labels as string[])) return missing
      } else if (await isHidden(row.tripId as string)) return missing
      const hasAt = row.atLat !== null && row.atLat !== undefined
      // Reshape so the AT anchor is a scrub-recognizable lat/lon pair, then
      // scrub. In-zone events are indistinguishable from missing ones — the
      // scrub errs private.
      const [payload] = await scrubbed<Row>([
        outsideTrips && !isOwner
          ? { event: strayView(node) }
          : {
              event: node,
              labels: row.labels,
              ...(hasAt ? { at: { lat: row.atLat, lon: row.atLon } } : {}),
            },
      ])
      if (!payload) return missing
      const { s3Key, mime } = node
      if (typeof s3Key !== 'string') return ok(payload)
      // Non-owners (friend and public tiers alike): images only. Photos are
      // re-encoded on capture (Optimized mode strips EXIF); raw videos/audio
      // keep QuickTime GPS + device metadata and stay owner-only until a
      // re-encode-on-ingest path exists.
      const isImage = typeof mime === 'string' && /^image\//i.test(mime)
      if (!isImage && deps.role !== 'owner') {
        return ok({
          ...payload,
          attachmentNote:
            'non-image attachments are owner-only (raw files can embed location metadata)',
        })
      }
      return ok({
        ...payload,
        attachmentUrl: await deps.presign(s3Key),
        attachmentExpiresInSec: 900,
      })
    }),
  )

  server.registerTool(
    'where_at',
    {
      title: 'Where was he?',
      description:
        'Nearest fix to a moment in time, plus the 5 nearest-in-time events, in any trip or ' +
        'outside all of them.',
      inputSchema: {
        iso_time: z.string().describe('ISO8601 instant, e.g. 2026-06-03T18:00:00Z'),
      },
    },
    guardTool('where_at', async ({ iso_time }: { iso_time: string }) => {
      const t = Date.parse(iso_time)
      if (Number.isNaN(t)) return fail(`"${iso_time}" is not an ISO8601 time`)
      const zones = await deps.zones.load()
      // Takedown overlay: this tool ranks across ALL trips, and its rows
      // carry no tripId for the row filter to key on — so hidden trips are
      // excluded in the query itself, and a caller limited to the trips the
      // ledger shows gets only those.
      const params = { t, ...(await shownParams()), gone: await goneIds() }
      // Over-fetch candidates: zone-interior fixes are scrubbed, the nearest
      // *visible* fix wins. S5 keeps drop-zone rows as coordinate-less husks,
      // and a nearest FIX must still carry coordinates — skip nulled rows.
      // The homepage shows no fix outside a trip, so the owner alone gets one.
      const fixes = await read(
        `MATCH (g:Geo) WHERE NOT g:Stay AND NOT g.eventId IN $gone
         OPTIONAL MATCH (tp:Trip)-[:INCLUDES]->(g)
         WITH g, tp.tripId AS trip
         WHERE ${tripShown('trip')} OR (trip IS NULL AND $strayTypes IS NULL)
         WITH g, abs(g.t - $t) AS dtMs
         ORDER BY dtMs, g.t, g.eventId LIMIT 25
         RETURN g.eventId AS eventId, g.lat AS lat, g.lon AS lon,
                g.createdAt AS createdAt, dtMs / 1000.0 AS dtSec`,
        params,
      )
      const nearest = scrubRows(fixes, zones).find(
        (row) => typeof row.lat === 'number' && typeof row.lon === 'number',
      )
      const events = await read(
        // NOT e:Synthetic — this tool ranks across ALL events (tripped and
        // untripped alike), so a leaked post-deploy smoke would otherwise rank
        // here. Exclude it in the query (openCypher common subset).
        `MATCH (e:Event) WHERE NOT e:Synthetic AND NOT e.eventId IN $gone
         OPTIONAL MATCH (tp:Trip)-[:INCLUDES]->(e)
         WITH e, tp.tripId AS trip
         WHERE ${nodeShown('e', 'trip')}
         WITH e, trip IS NULL AS outsideTrips, abs(e.t - $t) AS dtMs
         ORDER BY dtMs, e.t, e.eventId LIMIT 5
         ${withAnchor('e, outsideTrips, dtMs')} ORDER BY dtMs, e.t, e.eventId
         RETURN e.eventId AS eventId, e.type AS type, e.createdAt AS createdAt,
                e.text AS text, coalesce(e.lat, g.lat) AS lat, coalesce(e.lon, g.lon) AS lon,
                dtMs / 1000.0 AS dtSec, outsideTrips`,
        params,
      )
      const nearbyEvents = scrubRows(events, zones).map(({ outsideTrips, ...event }) =>
        outsideTrips === true && !isOwner ? { ...strayView(event), dtSec: event.dtSec } : event,
      )
      return ok({ time: iso_time, nearestFix: nearest ?? null, nearbyEvents })
    }),
  )

  const queryGraph = server.registerTool(
    'query_graph',
    {
      title: 'Query the graph (read-only)',
      description:
        'Read-only openCypher escape hatch. Writes are rejected (twice: here, and by the ' +
        'read-transaction/engine). LIMIT 200 injected when absent; 10 s timeout; results are ' +
        'privacy-scrubbed. Read graph://schema first.',
      inputSchema: {
        cypher: z.string().describe('openCypher common-subset query'),
        params: z.record(z.string(), z.unknown()).optional(),
      },
    },
    guardTool(
      'query_graph',
      async ({ cypher, params }: { cypher: string; params?: Record<string, unknown> }) => {
        const guard = guardCypher(cypher)
        if (!guard.ok) return fail(guard.error)
        // Takedown post-filter #2: `scrubbed` drops the rows that carry the id
        // of a withheld trip, but this tool's caller chooses the columns, and
        // `MATCH (t:Trip) RETURN t.name` returns no id. So rows that carry a
        // stored value of a withheld trip or event drop too. The values are
        // read before the query, for what the graph-writer removes once the
        // query has read it, and after it, for what reached a hidden trip
        // before the query ran.
        const withheld = [
          collectDeletedEventValues(await deps.deletedEvents.load()),
          await withheldTripValues(),
        ]
        let rows: Row[]
        try {
          // Enforcement #2 happens inside GraphClient.read: aura wraps the
          // statement in executeRead, so a write clause the regex missed dies
          // in the server's read transaction (Neptune: read-only IAM role).
          rows = await read(guard.cypher, params)
        } catch (err) {
          log.warn('query_graph rejected', { err })
          const detail = err instanceof Error ? err.message : String(err)
          return fail(`query failed: ${detail}`)
        }
        withheld.push(await withheldTripValues(), await collectSyntheticValues(read))
        // Any column here may come from a stay, so the stay margin applies to all.
        let out = await scrubbed(rows, STAY_ZONE_MARGIN_M)
        for (const values of withheld) out = dropRowsWithHiddenValues(out, values)
        // rowCount reflects what leaves, not what matched — a count gap would
        // itself leak that something was taken down.
        return ok({ rowCount: out.length, rows: out })
      },
    ),
  )
  // The owner's tool only (§7.1). The scrub compares stored values, and a
  // value the caller's own query computes, such as toString(g.lat), passes
  // it. Every other tier gets the SDK's unknown-tool error.
  if (!isOwner) queryGraph.remove()

  // ------------------------------------------------------------ resources

  server.registerResource(
    'graph-schema',
    'graph://schema',
    {
      title: 'Graph schema',
      description:
        'Labels, properties, edge directions, the t/seq ordering idiom, and worked queries' +
        (isOwner ? ' — read this before query_graph.' : '.'),
      mimeType: 'text/markdown',
    },
    async () => ({
      contents: [
        {
          uri: 'graph://schema',
          mimeType: 'text/markdown',
          text: isOwner ? GRAPH_SCHEMA_MD + QUERY_GRAPH_NOTES_MD : GRAPH_SCHEMA_MD,
        },
      ],
    }),
  )

  server.registerResource(
    'graph-stats',
    'graph://stats',
    {
      title: 'Graph stats',
      description: 'Node and edge counts by label/type.',
      mimeType: 'application/json',
    },
    async () => {
      let nodes: Row[]
      let edges: Row[]
      if (isOwner) {
        nodes = await read(
          `MATCH (n) UNWIND labels(n) AS label
           WITH label, count(*) AS count
           RETURN label, count ORDER BY label`,
        )
        edges = await read(
          `MATCH ()-[r]->()
           WITH type(r) AS type, count(*) AS count
           RETURN type, count ORDER BY type`,
        )
      } else {
        // Friends and anonymous callers get the counts of the graph without
        // the trips withheld from them, each with the nodes it includes or
        // covers, without the events outside every trip that are no strays,
        // and without the edges that touch any of these. A stray counts by
        // its type alone. Each count is one query that looks up the trip of
        // every node it counts; totals less a second read of the withheld
        // share would count a withheld node deleted between the two reads.
        const params = await shownParams()
        // A node's trip is the node itself when the node is a Trip, else the
        // Trip that includes or covers it.
        ;[nodes, edges] = await Promise.all([
          read(
            `MATCH (n)
             OPTIONAL MATCH (t:Trip)-[:INCLUDES|COVERS]->(n)
             WITH n, CASE WHEN n:Trip THEN n.tripId ELSE t.tripId END AS trip
             WHERE ${nodeShown('n', 'trip')}
             UNWIND labels(n) AS label
             WITH trip, label WHERE trip IS NOT NULL OR ${isStrayLabelCypher('label')}
             WITH label, count(*) AS count
             RETURN label, count ORDER BY label`,
            params,
          ),
          read(
            `MATCH (a)-[r]->(b)
             OPTIONAL MATCH (ta:Trip)-[:INCLUDES|COVERS]->(a)
             OPTIONAL MATCH (tb:Trip)-[:INCLUDES|COVERS]->(b)
             WITH r, a, b, CASE WHEN a:Trip THEN a.tripId ELSE ta.tripId END AS tripA,
                  CASE WHEN b:Trip THEN b.tripId ELSE tb.tripId END AS tripB
             WHERE ${nodeShown('a', 'tripA')} AND ${nodeShown('b', 'tripB')}
             WITH type(r) AS type, count(*) AS count
             RETURN type, count ORDER BY type`,
            params,
          ),
        ])
      }
      return {
        contents: [
          {
            uri: 'graph://stats',
            mimeType: 'application/json',
            text: JSON.stringify({ nodes, edges }, null, 2),
          },
        ],
      }
    },
  )

  // -------------------------------------------------------------- prompts

  for (const prompt of PROMPTS) {
    const { name, title, description, args } = prompt
    if (args) {
      const argsSchema = Object.fromEntries(
        Object.entries(args).map(([argName, argDescription]) => [
          argName,
          z.string().optional().describe(argDescription),
        ]),
      )
      server.registerPrompt(name, { title, description, argsSchema }, async (received) =>
        userMessage(prompt.build(received)),
      )
    } else {
      server.registerPrompt(name, { title, description }, async () =>
        userMessage(prompt.build({})),
      )
    }
  }

  return server
}
