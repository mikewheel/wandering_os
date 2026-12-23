import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { APIGatewayProxyEventV2 } from 'aws-lambda'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { randomUUID } from 'node:crypto'
import { hashToken, type Envelope, type PrivacyZone, type WithheldReason } from '@wos/shared'
import { GRAPH_SCHEMA_MD } from '../src/schema-resource.js'
import { writeEnvelope } from '@wos/graph-writer/src/writer.js'
import { dockerUp, eid, makeEnvelope, startHarness, type Harness } from '@wos/graph-writer/test/harness.js'
import { ATLAS_KEY, publishAtlasStrays } from '../../publisher/src/atlas.js'
import { atlasSchema } from '../../publisher/src/schema.js'
import { createGraphStraySource } from '../../publisher/src/source.js'
import { memoryWebWriter } from '../../publisher/test/helpers.js'
import { createMcpHandler, createRoleServerFactory } from '../src/handler.js'
import { hiddenTripsFor } from '../src/hiddenTrips.js'
import type { LedgerScanSource } from '../src/ledgerScan.js'
import { createWosMcpServer, type WosMcpDeps, type WosRole } from '../src/server.js'
import { containsZoneCoord } from '../src/scrub.js'
import { ledgerOf, noDeletes } from './ledger.js'

/**
 * §15 MCP integration row, same pattern as the graph-writer harness: seed a
 * `test-` trip through the real writer, then exercise every tool end-to-end
 * through a real MCP client. Acceptance (§7.4): no output ever contains
 * `battery`, `idfv`, or a zone-interior coordinate.
 */

const TRIP = `test-mcp-${randomUUID()}`
/** A ledger scan that shows TRIP, and no other trip, to friends and anonymous callers. */
const showsTrip = ledgerOf([[TRIP, null]])

const ZONE: PrivacyZone = {
  id: 'z-home',
  name: 'home',
  center: { lat: 40.7, lon: -74.0 },
  radiusM: 400,
  kind: 'home',
}
const INSIDE = { lat: 40.7, lon: -74.0 } // dead center of the zone
const T0 = Date.parse('2026-06-02T17:00:00.000Z')
const at = (sec: number): string => new Date(T0 + sec * 1000).toISOString()

// eid() offsets namespaced away from the graph-writer's own tests
const E = {
  tripStart: eid(9100),
  loc1: eid(9101),
  loc2Inside: eid(9102),
  noteInZone: eid(9103),
  photo: eid(9104),
  loc3: eid(9105),
  noteOutside: eid(9106),
  stay: eid(9107),
} as const

const seed: Envelope[] = [
  makeEnvelope({ eventId: E.tripStart, type: 'trip_start', tripId: TRIP, createdAt: at(0), text: 'MCP Test Trip' }),
  makeEnvelope({ eventId: E.loc1, type: 'location', tripId: TRIP, createdAt: at(60), meta: { lat: 40.72, lon: -74.0 } }),
  makeEnvelope({ eventId: E.loc2Inside, type: 'location', tripId: TRIP, createdAt: at(120), meta: INSIDE }),
  // anchors (AT) to loc2Inside — must vanish from every friend-facing output
  makeEnvelope({ eventId: E.noteInZone, type: 'note', tripId: TRIP, createdAt: at(140), text: 'note anchored in the zone' }),
  makeEnvelope({
    eventId: E.photo,
    type: 'photo',
    tripId: TRIP,
    createdAt: at(180),
    text: 'sunset over the river',
    meta: {
      lat: 40.721,
      lon: -74.001,
      s3Key: `assets/${TRIP}/photo.jpg`,
      mime: 'image/jpeg',
      // belt-and-suspenders: the writer never graphs device metadata (§6.1)
      device: { idfv: 'ABCDEF', batteryLevel: 0.42, thermalState: 'nominal', model: 'iPhone17,1' },
    },
  }),
  makeEnvelope({ eventId: E.loc3, type: 'location', tripId: TRIP, createdAt: at(240), meta: { lat: 40.73, lon: -74.01 } }),
  // anchors (AT) to loc3, 10 s away — visible, with borrowed coordinates
  makeEnvelope({ eventId: E.noteOutside, type: 'note', tripId: TRIP, createdAt: at(250), text: 'ramen counter' }),
  makeEnvelope({
    eventId: E.stay,
    type: 'stay',
    tripId: TRIP,
    createdAt: at(200),
    meta: { lat: 40.73, lon: -74.01, durationMin: 45 },
  }),
  // no trip_end — the trip stays live (list_trips must say so)
]

describe.skipIf(!dockerUp && !process.env.WOS_GRAPH_URI)('MCP tools against a seeded graph', () => {
  let harness: Harness
  let client: Client
  let server: McpServer
  /** query_graph answers the owner token only. */
  let ownerClient: Client
  let ownerServer: McpServer
  const presigned: string[] = []

  beforeAll(async () => {
    harness = await startHarness()
    const ports = harness.makePorts()
    for (const envelope of seed) {
      expect(await writeEnvelope(envelope, ports)).toBe('graphed')
    }

    server = createWosMcpServer({
      graph: harness.graph,
      zones: { load: async () => [ZONE] },
      deletedEvents: noDeletes,
      hiddenTrips: hiddenTripsFor(undefined, showsTrip),
      presign: async (s3Key) => {
        presigned.push(s3Key)
        return `https://assets.test/${s3Key}?X-Amz-Signature=stub&X-Amz-Expires=900`
      },
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    client = new Client({ name: 'int-test', version: '0.0.0' })
    await client.connect(clientTransport)

    ownerServer = createWosMcpServer({
      graph: harness.graph,
      zones: { load: async () => [ZONE] },
      deletedEvents: noDeletes,
      hiddenTrips: { load: async () => new Set<string>() },
      presign: async (s3Key) => `https://assets.test/${s3Key}`,
      role: 'owner',
    })
    const [ownerClientTransport, ownerServerTransport] = InMemoryTransport.createLinkedPair()
    await ownerServer.connect(ownerServerTransport)
    ownerClient = new Client({ name: 'int-test-owner', version: '0.0.0' })
    await ownerClient.connect(ownerClientTransport)
  })

  afterAll(async () => {
    await client?.close()
    await server?.close()
    await ownerClient?.close()
    await ownerServer?.close()
    if (harness) {
      await harness.graph.transaction(async (run) => {
        await run(
          `MATCH (t:Trip {tripId:$tripId}) OPTIONAL MATCH (t)-[:INCLUDES]->(e:Event)
           DETACH DELETE t, e`,
          { tripId: TRIP },
        )
        await run(`MATCH (d:Day) WHERE d.key STARTS WITH $prefix DETACH DELETE d`, {
          prefix: `${TRIP}#`,
        })
      })
      await harness.stop()
    }
  })

  const call = async (
    name: string,
    args: Record<string, unknown> = {},
    via: Client = client,
  ): Promise<unknown> => {
    const result = (await via.callTool({ name, arguments: args })) as CallToolResult
    expect(result.isError, `${name} returned an error: ${JSON.stringify(result.content)}`).toBeFalsy()
    const first = result.content?.[0]
    if (first?.type !== 'text') throw new Error(`${name} returned no text content`)
    return JSON.parse(first.text)
  }

  const callRaw = async (
    name: string,
    args: Record<string, unknown>,
    via: Client = client,
  ): Promise<CallToolResult> => (await via.callTool({ name, arguments: args })) as CallToolResult

  /** A client of the server for one tier over the seeded graph, with the ledger scan the test gives. */
  const connectAs = async (
    role: WosRole,
    ledger: LedgerScanSource,
    graph: WosMcpDeps['graph'] = harness.graph,
  ) => {
    const tierServer = createWosMcpServer({
      graph,
      zones: { load: async () => [ZONE] },
      deletedEvents: noDeletes,
      hiddenTrips: hiddenTripsFor(role, ledger),
      presign: async (s3Key) => `https://assets.test/${s3Key}`,
      role,
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await tierServer.connect(serverTransport)
    const tierClient = new Client({ name: `int-test-${role}`, version: '0.0.0' })
    await tierClient.connect(clientTransport)
    return {
      client: tierClient,
      close: async () => {
        await tierClient.close()
        await tierServer.close()
      },
    }
  }

  const deleteTrip = (tripId: string) =>
    harness.graph.transaction(async (run) => {
      await run(
        `MATCH (t:Trip {tripId:$tripId}) OPTIONAL MATCH (t)-[:INCLUDES]->(e:Event)
         DETACH DELETE t, e`,
        { tripId },
      )
      await run(`MATCH (d:Day) WHERE d.key STARTS WITH $prefix DETACH DELETE d`, { prefix: `${tripId}#` })
    })

  type WhereAt = { nearestFix: { eventId: string } | null; nearbyEvents: { eventId: string }[] }

  type Stats = { nodes: { label: string; count: number }[]; edges: { type: string; count: number }[] }
  const readStats = async (via: Client): Promise<Stats> => {
    const { contents } = await via.readResource({ uri: 'graph://stats' })
    return JSON.parse((contents[0] as { text: string }).text) as Stats
  }

  /** The counts of graph://stats by label and edge type. */
  type Counts = Record<string, number>
  const countsOf = async (via: Client): Promise<Counts> => {
    const { nodes, edges } = await readStats(via)
    return Object.fromEntries([
      ...nodes.map(({ label, count }) => [label, count]),
      ...edges.map(({ type, count }) => [type, count]),
    ])
  }
  /** What the first counts have beyond the second. */
  const beyond = (more: Counts, less: Counts): Counts =>
    Object.fromEntries(
      Object.entries(more)
        .map(([key, count]): [string, number] => [key, count - (less[key] ?? 0)])
        .filter(([, count]) => count !== 0),
    )

  it('list_trips reports the live trip with counts and km', async () => {
    const { trips } = (await call('list_trips')) as { trips: Record<string, unknown>[] }
    const trip = trips.find((row) => row.tripId === TRIP)
    expect(trip).toBeDefined()
    expect(trip).toMatchObject({ name: 'MCP Test Trip', status: 'live', eventCount: 8 })
    expect(trip!.km as number).toBeGreaterThan(0)
    expect(trip!.startedAt).toBe(at(0))
  })

  it('get_trip returns metadata, per-label stats, and days', async () => {
    const trip = (await call('get_trip', { tripId: TRIP })) as {
      labelCounts: { label: string; count: number }[]
      days: { date: string; events: number }[]
      km: number
      status: string
    }
    expect(trip.status).toBe('live')
    const byLabel = Object.fromEntries(trip.labelCounts.map((row) => [row.label, row.count]))
    expect(byLabel).toMatchObject({ Location: 3, Note: 2, Photo: 1, Marker: 1, Stay: 1, Derived: 1 })
    expect(byLabel.Geo).toBe(5) // 3 locations + photo + stay
    expect(trip.days.length).toBeGreaterThan(0)
    expect(trip.days[0]!.events).toBe(8)
    expect(trip.km).toBeGreaterThan(0)
  })

  it('get_trip on an unknown trip fails friendly', async () => {
    const result = await callRaw('get_trip', { tripId: 'test-nope' })
    expect(result.isError).toBe(true)
  })

  it('get_route drops the in-zone fix (the gap is the feature) and keeps order', async () => {
    const feature = (await call('get_route', { tripId: TRIP })) as {
      geometry: { type: string; coordinates: [number, number][] }
      properties: { totalPoints: number; returnedPoints: number }
    }
    expect(feature.geometry.type).toBe('LineString')
    // 4 non-stay Geo events, one inside the zone
    expect(feature.properties.totalPoints).toBe(4)
    expect(feature.geometry.coordinates).toEqual([
      [-74.0, 40.72],
      [-74.001, 40.721],
      [-74.01, 40.73],
    ])
  })

  it('get_route decimates to maxPoints keeping the last point', async () => {
    const feature = (await call('get_route', { tripId: TRIP, maxPoints: 2 })) as {
      geometry: { coordinates: [number, number][] }
    }
    expect(feature.geometry.coordinates.length).toBeLessThanOrEqual(2)
    expect(feature.geometry.coordinates.at(-1)).toEqual([-74.01, 40.73])
  })

  it('get_timeline orders events, borrows AT coords, and nulls zone-anchored coords (S5)', async () => {
    const { events } = (await call('get_timeline', { tripId: TRIP })) as {
      events: Record<string, unknown>[]
    }
    const ids = events.map((event) => event.eventId)
    // every event, in order — S5 keeps drop-zone rows with nulled coordinates
    expect(ids).toEqual([
      E.tripStart, E.loc1, E.loc2Inside, E.noteInZone, E.photo, E.stay, E.loc3, E.noteOutside,
    ])
    const note = events.find((event) => event.eventId === E.noteOutside)!
    expect(note.lat).toBe(40.73) // borrowed from loc3 via AT
    expect(note.lon).toBe(-74.01)
    // the in-zone fix and its anchored note survive, but their coords null out
    for (const eventId of [E.loc2Inside, E.noteInZone]) {
      expect(events.find((event) => event.eventId === eventId)).toMatchObject({
        lat: null,
        lon: null,
      })
    }
  })

  it('get_timeline filters by type and paginates with a cursor', async () => {
    const page1 = (await call('get_timeline', { tripId: TRIP, types: ['location'], limit: 1 })) as {
      events: Record<string, unknown>[]
      nextCursor: string | null
    }
    expect(page1.events.map((event) => event.eventId)).toEqual([E.loc1])
    expect(page1.nextCursor).not.toBeNull()
    const page2 = (await call('get_timeline', {
      tripId: TRIP,
      types: ['location'],
      cursor: page1.nextCursor,
      limit: 10,
    })) as { events: Record<string, unknown>[] }
    // S5: loc2Inside survives with nulled coords, then loc3
    expect(page2.events.map((event) => event.eventId)).toEqual([E.loc2Inside, E.loc3])
    expect(page2.events[0]).toMatchObject({ lat: null, lon: null })
  })

  describe('a timeline whose events share times', () => {
    const PAGED = `test-mcp-paged-${randomUUID()}`
    const spot = { lat: 40.75, lon: -73.99 }
    const nextSpot = { lat: 40.76, lon: -73.98 }
    const noSeq = { seq: undefined } // as Flink sends its stays
    /** In timeline order: by time, then by seq with the events that have none last, then by id. */
    const kinds: Partial<Envelope>[] = [
      { type: 'photo', createdAt: '1969-07-20T20:17:40.000Z', text: 'a scan' },
      { type: 'trip_start', createdAt: at(0), text: 'Paged' },
      { type: 'location', createdAt: at(60), meta: spot },
      { type: 'note', createdAt: at(60), text: 'same time as the fix' },
      { type: 'note', createdAt: at(60), ...noSeq },
      { type: 'stay', createdAt: at(60), meta: { ...spot, durationMin: 20 }, ...noSeq },
      { type: 'stay', createdAt: at(60), meta: { ...spot, durationMin: 25 }, ...noSeq },
      { type: 'stay', createdAt: at(1200), meta: { ...spot, durationMin: 30 }, ...noSeq },
      { type: 'location', createdAt: at(1260), meta: nextSpot },
      { type: 'stay', createdAt: at(1260), meta: { ...nextSpot, durationMin: 35 }, ...noSeq },
      { type: 'note', createdAt: at(1300), text: 'the last one' },
    ]
    const ordered = kinds.map((kind, i) => makeEnvelope({ eventId: eid(9270 + i), tripId: PAGED, ...kind }))
    const ids = ordered.map((event) => event.eventId)

    type Page = { events: { eventId: string }[]; nextCursor: string | null }
    let friend: Awaited<ReturnType<typeof connectAs>>
    const pageOf = async (args: Record<string, unknown>): Promise<Page> =>
      (await call('get_timeline', { tripId: PAGED, ...args }, friend.client)) as Page

    beforeAll(async () => {
      const ports = harness.makePorts()
      // The latest arrives first, so the graph holds the events in another order.
      for (const envelope of [...ordered].reverse()) expect(await writeEnvelope(envelope, ports)).toBe('graphed')
      // Graph writes that overlap can leave an event a second anchor.
      await harness.graph.transaction((run) =>
        run(
          `MATCH (e:Event {eventId:$note}), (g:Event {eventId:$fix})
           CREATE (e)-[:AT {dtSec: 1240.0}]->(g)`,
          { note: ids.at(-1), fix: ids[2] },
        ),
      )
      friend = await connectAs('friend', ledgerOf([[PAGED, null]]))
    })

    afterAll(async () => {
      await friend?.close()
      if (harness) await deleteTrip(PAGED)
    })

    it('comes whole from pages of any size, each event once', async () => {
      const whole = await pageOf({ limit: 200 })
      expect(whole.events.map((event) => event.eventId)).toEqual(ids)
      expect(whole.events.at(-1)).toMatchObject(nextSpot) // from its nearer anchor
      expect(whole.nextCursor).toBeNull()

      for (let limit = 1; limit <= ids.length + 1; limit += 1) {
        const pages: Page[] = []
        do {
          const cursor = pages.at(-1)?.nextCursor
          pages.push(await pageOf({ limit, ...(cursor ? { cursor } : {}) }))
        } while (pages.at(-1)!.nextCursor !== null)
        expect(pages.flatMap((page) => page.events), `pages of ${limit}`).toEqual(whole.events)
        for (const page of pages.slice(0, -1)) expect(page.events).toHaveLength(limit)
      }
    })

    it('takes no other cursor than one of its pages', async () => {
      const { t, seq } = (await pageOf({ limit: 3 })).events.at(-1) as unknown as { t: number; seq: string }
      // the first is the form that cursors had without the id
      for (const cursor of [`${t}|${seq}`, `|${seq}|${ids[2]}`, 'yesterday', '']) {
        const answer = await callRaw('get_timeline', { tripId: PAGED, cursor }, friend.client)
        expect(answer).toMatchObject({
          isError: true,
          content: [{ text: expect.stringContaining('leave it out to start from the first event') as string }],
        })
      }
    })
  })

  it('get_timeline shows a moved event at its new time and place, and no place inside a zone', async () => {
    const trip = `test-mcp-moved-${randomUUID()}`
    const outside = { lat: 40.751, lon: -73.991 }
    const events = [
      makeEnvelope({ eventId: eid(9130), type: 'trip_start', tripId: trip, createdAt: at(0), text: 'Moved' }),
      makeEnvelope({ eventId: eid(9131), type: 'location', tripId: trip, createdAt: at(60), meta: { lat: 40.75, lon: -73.99 } }),
      makeEnvelope({ eventId: eid(9132), type: 'note', tripId: trip, createdAt: at(90), text: 'captured outside', meta: { lat: 40.76, lon: -73.98 } }),
      makeEnvelope({ eventId: eid(9133), type: 'photo', tripId: trip, createdAt: at(100), text: 'no place yet' }),
      makeEnvelope({ eventId: eid(9134), type: 'location', tripId: trip, createdAt: at(300), meta: { lat: 40.752, lon: -73.992 } }),
    ]
    const edit = (n: number, target: number, meta: Envelope['meta']) =>
      makeEnvelope({
        eventId: eid(n), type: 'event_edit', tripId: trip, createdAt: at(400), text: null,
        meta: { targetEventId: eid(target), ...meta },
      })
    const ports = harness.makePorts()
    const friend = await connectAs('friend', ledgerOf([[trip, null]]))
    try {
      // the photo's edit arrives before the photo, the note's after the note
      const arrivals = [edit(9136, 9133, { place: outside }), ...events, edit(9135, 9132, { newCreatedAt: at(200), place: INSIDE })]
      for (const envelope of arrivals) expect(await writeEnvelope(envelope, ports)).toBe('graphed')
      const { events: timeline } = (await call('get_timeline', { tripId: trip }, friend.client)) as {
        events: Record<string, unknown>[]
      }
      expect(timeline.map(({ eventId, createdAt, lat, lon }) => [eventId, createdAt, lat, lon])).toEqual([
        [eid(9130), at(0), 40.75, -73.99],
        [eid(9131), at(60), 40.75, -73.99],
        [eid(9133), at(100), outside.lat, outside.lon],
        [eid(9132), at(200), null, null],
        [eid(9134), at(300), 40.752, -73.992],
      ])
      expect(containsZoneCoord(timeline, [ZONE])).toBe(false)
      const rows = await call(
        'query_graph',
        {
          cypher: `MATCH (:Trip {tripId:'${trip}'})-[:INCLUDES]->(e:Geo) RETURN e.eventId AS eventId, e.lat AS lat, e.lon AS lon`,
        },
        ownerClient,
      ) as { rows: { eventId: string; lat: number | null }[] }
      // the note moved into the zone is there, without its coordinates
      expect(rows.rows.find((row) => row.eventId === eid(9132))).toMatchObject({ lat: null })
      expect(containsZoneCoord(rows, [ZONE])).toBe(false)
    } finally {
      await friend.close()
      await harness.graph.transaction(async (run) => {
        await run(
          `MATCH (t:Trip {tripId:$tripId}) OPTIONAL MATCH (t)-[:INCLUDES]->(e:Event)
           DETACH DELETE t, e`,
          { tripId: trip },
        )
        await run(`MATCH (d:Day) WHERE d.key STARTS WITH $prefix DETACH DELETE d`, {
          prefix: `${trip}#`,
        })
      })
    }
  })

  it('get_stays returns dwells with duration and nearby event counts', async () => {
    const { stays } = (await call('get_stays', { tripId: TRIP })) as {
      stays: Record<string, unknown>[]
    }
    expect(stays).toHaveLength(1)
    expect(stays[0]).toMatchObject({ eventId: E.stay, durationMin: 45, startedAt: at(200) })
    // window [t0+200 s, t0+200 s+45 min] contains loc3 (240 s) and noteOutside (250 s)
    expect(stays[0]!.nearbyEvents).toBe(2)
  })

  it('get_stays counts events up to the exact end of a stay, which its rounded duration passes', async () => {
    // 10 min 40 s rounds to 11 min; the second note falls between the two ends.
    const trip = `test-mcp-stay-end-${randomUUID()}`
    const events = [
      makeEnvelope({ eventId: eid(9120), type: 'trip_start', tripId: trip, createdAt: at(0), text: 'Stay end' }),
      makeEnvelope({ eventId: eid(9121), type: 'location', tripId: trip, createdAt: at(60), meta: { lat: 40.75, lon: -73.99 } }),
      makeEnvelope({ eventId: eid(9122), type: 'note', tripId: trip, createdAt: at(700), text: 'at the exact end' }),
      makeEnvelope({ eventId: eid(9123), type: 'note', tripId: trip, createdAt: at(710), text: 'after the exact end' }),
      makeEnvelope({
        eventId: eid(9124),
        type: 'stay',
        tripId: trip,
        createdAt: at(60),
        meta: { lat: 40.75, lon: -73.99, start: at(60), end: at(700), durationMin: 11 },
      }),
    ]
    const ports = harness.makePorts()
    const friend = await connectAs('friend', ledgerOf([[trip, null]]))
    try {
      for (const envelope of events) expect(await writeEnvelope(envelope, ports)).toBe('graphed')
      const { stays } = (await call('get_stays', { tripId: trip }, friend.client)) as {
        stays: Record<string, unknown>[]
      }
      expect(stays).toEqual([expect.objectContaining({ eventId: eid(9124), durationMin: 11, nearbyEvents: 2 })])
    } finally {
      await friend.close()
      await harness.graph.transaction(async (run) => {
        await run(
          `MATCH (t:Trip {tripId:$tripId}) OPTIONAL MATCH (t)-[:INCLUDES]->(e:Event)
           DETACH DELETE t, e`,
          { tripId: trip },
        )
        await run(`MATCH (d:Day) WHERE d.key STARTS WITH $prefix DETACH DELETE d`, {
          prefix: `${trip}#`,
        })
      })
    }
  })

  it('get_event returns the full node plus a 15-min presigned attachment URL', async () => {
    const detail = (await call('get_event', { eventId: E.photo })) as {
      event: Record<string, unknown>
      labels: string[]
      attachmentUrl?: string
      attachmentExpiresInSec?: number
    }
    expect(detail.event).toMatchObject({
      eventId: E.photo,
      type: 'photo',
      text: 'sunset over the river',
      mime: 'image/jpeg',
    })
    expect(detail.labels).toEqual(expect.arrayContaining(['Event', 'Photo', 'Geo']))
    expect(detail.attachmentUrl).toContain(`assets/${TRIP}/photo.jpg`)
    expect(detail.attachmentExpiresInSec).toBe(900)
    expect(presigned).toContain(`assets/${TRIP}/photo.jpg`)
  })

  it('get_event resolves AT coordinates for non-Geo events', async () => {
    const detail = (await call('get_event', { eventId: E.noteOutside })) as {
      at?: { lat: number; lon: number }
    }
    expect(detail.at).toEqual({ lat: 40.73, lon: -74.01 })
  })

  it('get_event returns drop-zone events with nulled coords (S5); true misses still error', async () => {
    // the in-zone fix: own lat/lon null out, the row survives
    const fix = (await call('get_event', { eventId: E.loc2Inside })) as {
      event: Record<string, unknown>
    }
    expect(fix.event).toMatchObject({ eventId: E.loc2Inside, lat: null, lon: null })
    // the anchored note: its AT anchor nulls out
    const note = (await call('get_event', { eventId: E.noteInZone })) as {
      event: Record<string, unknown>
      at?: { lat: unknown; lon: unknown }
    }
    expect(note.event.eventId).toBe(E.noteInZone)
    expect(note.at).toEqual({ lat: null, lon: null })
    // a genuinely missing event still reads as unavailable
    const result = await callRaw('get_event', { eventId: 'test-not-an-event' })
    expect(result.isError).toBe(true)
    expect((result.content?.[0] as { text: string }).text).toContain('is available')
  })

  it('where_at skips zone-interior fixes and returns nearest visible one', async () => {
    // t0+120 s: the raw nearest fix is loc2Inside (dead center of the zone);
    // the nearest *visible* fix is loc1, 60 s away.
    const result = (await call('where_at', { iso_time: at(120) })) as {
      nearestFix: Record<string, unknown> | null
      nearbyEvents: Record<string, unknown>[]
    }
    expect(result.nearestFix).not.toBeNull()
    expect(result.nearestFix!.eventId).toBe(E.loc1)
    expect(result.nearbyEvents.length).toBeGreaterThan(0)
    expect(result.nearbyEvents.length).toBeLessThanOrEqual(5)
    // S5: in-zone rows may appear, but never with a zone-interior coordinate
    for (const event of result.nearbyEvents) {
      expect(containsZoneCoord(event, [ZONE])).toBe(false)
      if (event.eventId === E.loc2Inside || event.eventId === E.noteInZone) {
        expect(event).toMatchObject({ lat: null, lon: null })
      }
    }
  })

  it('where_at ranks equally near events by time, then id, and gives each once', async () => {
    const trip = `test-mcp-ties-${randomUUID()}`
    const noon = Date.parse('2026-11-01T12:00:00.000Z')
    const place = { lat: 40.76, lon: -73.98 }
    const ranked = (
      [
        [-60, { type: 'location', meta: { lat: 40.75, lon: -73.99 } }],
        [-60, { text: 'a minute before' }],
        [60, { type: 'location', meta: place }],
        [60, { text: 'a minute after' }],
        [60, { text: 'a fifth' }],
        [60, { text: 'a sixth' }],
      ] as [number, Partial<Envelope>][]
    ).map(([sec, event], i) =>
      makeEnvelope({ eventId: eid(9281 + i), tripId: trip, createdAt: new Date(noon + sec * 1000).toISOString(), ...event }),
    )
    const ids = ranked.map((event) => event.eventId)
    const ports = harness.makePorts()
    const { client: friend, close } = await connectAs('friend', ledgerOf([[trip, null]]))
    try {
      // The latest arrives first, so the graph holds the events in another order.
      for (const envelope of [...ranked].reverse()) expect(await writeEnvelope(envelope, ports)).toBe('graphed')
      // Graph writes that overlap can leave an event a second anchor.
      await harness.graph.transaction((run) =>
        run(
          `MATCH (e:Event {eventId:$note}), (g:Event {eventId:$fix})
           CREATE (e)-[:AT {dtSec: 120.0}]->(g)`,
          { note: ids[3], fix: ids[0] },
        ),
      )
      const { nearestFix, nearbyEvents } = (await call('where_at', { iso_time: new Date(noon).toISOString() }, friend)) as {
        nearestFix: { eventId: string }
        nearbyEvents: { eventId: string }[]
      }
      expect(nearestFix.eventId).toBe(ids[0])
      expect(nearbyEvents.map((event) => event.eventId)).toEqual(ids.slice(0, 5))
      // The nearer anchor gives the place, here and in get_event.
      expect(nearbyEvents[3]).toMatchObject(place)
      expect(await call('get_event', { eventId: ids[3] }, friend)).toMatchObject({ at: place })
    } finally {
      await close()
      await deleteTrip(trip)
    }
  })

  it('a synthetic (smoke) event never surfaces on a friend-facing tool', async () => {
    // Seed an untripped `meta.smoke:true` note through the REAL writer (so it
    // gets the :Synthetic label) — the exact shape the post-deploy smoke
    // produces — then assert it is excluded from where_at's cross-trip event
    // ranking even when it is the nearest-in-time event.
    const smokeId = eid(9199)
    const smoke = makeEnvelope({
      eventId: smokeId,
      type: 'note',
      tripId: null,
      createdAt: at(140), // right next to noteInZone — would otherwise rank near
      text: 'wos smoke test — safe to delete',
      meta: { smoke: true },
    })
    const ports = harness.makePorts()
    expect(await writeEnvelope(smoke, ports)).toBe('graphed')
    try {
      const result = (await call('where_at', { iso_time: at(140) })) as {
        nearbyEvents: Record<string, unknown>[]
      }
      expect(result.nearbyEvents.map((e) => e.eventId)).not.toContain(smokeId)
      // query_graph: a projection with no label column still withholds it,
      // while the real notes around it still come back.
      const texts = (await call(
        'query_graph',
        { cypher: 'MATCH (e:Note) RETURN e.eventId AS id, e.text AS text' },
        ownerClient,
      )) as { rows: { id: string; text: string }[] }
      expect(texts.rows.length).toBeGreaterThan(0)
      expect(texts.rows.map((r) => r.id)).not.toContain(smokeId)
      expect(texts.rows.map((r) => r.text)).not.toContain('wos smoke test — safe to delete')
    } finally {
      await harness.graph.transaction(async (run) => {
        await run(`MATCH (e:Event {eventId:$id}) DETACH DELETE e`, { id: smokeId })
      })
    }
  })

  it('once a question to @bot is deleted, no tool returns its reply, also one stored before the question', async () => {
    // An untripped reply and its question have different Kafka keys, so a
    // replay can store the reply first, without its REPLIES_TO edge.
    const later = (sec: number) => at(30 * 86_400 + sec)
    const question = makeEnvelope({ eventId: eid(9180), type: 'note', tripId: null, createdAt: later(0), text: '@bot where am I?' })
    const reply = makeEnvelope({
      eventId: eid(9181),
      type: 'bot_reply',
      tripId: null,
      createdAt: later(30),
      text: 'On the pier.',
      meta: { replyTo: question.eventId },
    })
    const deletion = makeEnvelope({
      eventId: eid(9182),
      type: 'event_delete',
      tripId: null,
      createdAt: later(60),
      meta: { targetEventId: question.eventId },
    })
    const nearby = async (): Promise<unknown[]> => {
      const result = (await call('where_at', { iso_time: later(30) })) as { nearbyEvents: { eventId: string }[] }
      return result.nearbyEvents.map((event) => event.eventId)
    }
    const ports = harness.makePorts()
    try {
      for (const env of [reply, question]) expect(await writeEnvelope(env, ports)).toBe('graphed')
      expect(await nearby()).toEqual(expect.arrayContaining([question.eventId, reply.eventId]))
      expect(await writeEnvelope(deletion, ports)).toBe('graphed')
      const left = await nearby()
      expect(left).not.toContain(question.eventId)
      expect(left).not.toContain(reply.eventId)
      const detail = await callRaw('get_event', { eventId: reply.eventId })
      expect(detail.isError).toBe(true)
    } finally {
      await harness.graph.transaction(async (run) => {
        await run(`MATCH (e:Event) WHERE e.eventId IN $ids DETACH DELETE e`, {
          ids: [question.eventId, reply.eventId],
        })
      })
    }
  })

  it('the route query in the schema text leaves stays out', async () => {
    const example = GRAPH_SCHEMA_MD.match(/The track of a trip[\s\S]*?```cypher\n([\s\S]*?)```/)![1]!
    const rows = await harness.graph.read(example, { tripId: TRIP })
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.map((row) => row.createdAt)).not.toContain(at(200)) // the seeded stay
  })

  it('where_at rejects garbage time input with a friendly error', async () => {
    const result = await callRaw('where_at', { iso_time: 'last tuesday-ish' })
    expect(result.isError).toBe(true)
  })

  it('query_graph rejects writes with a friendly error (enforcement #1)', async () => {
    const result = await callRaw('query_graph', { cypher: "CREATE (n:Evil {x: 1}) RETURN n" }, ownerClient)
    expect(result.isError).toBe(true)
    const text = (result.content?.[0] as { text: string }).text
    expect(text).toMatch(/read-only/i)
    expect(text).toContain('CREATE')
  })

  it('a write clause smuggled past the regex dies in executeRead (enforcement #2)', async () => {
    // "FOREACH (… | SET …)" — SET is caught by the regex, so craft one the
    // regex WOULD catch and verify layer 2 independently by calling the graph
    // client directly with a write.
    await expect(
      harness.graph.read(`MATCH (n:Event {eventId:$id}) SET n.hacked = true RETURN n`, {
        id: E.photo,
      }),
    ).rejects.toThrow()
  })

  it('query_graph runs reads, injects LIMIT, and scrubs zone rows', async () => {
    const result = (await call(
      'query_graph',
      {
        cypher: `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(g:Geo) WITH g ORDER BY g.t RETURN g.lat AS lat, g.lon AS lon`,
        params: { tripId: TRIP },
      },
      ownerClient,
    )) as { rows: { lat: number | null; lon: number | null }[]; rowCount: number }
    // S5: all 5 Geo rows return; the in-zone one is a coordinate-less husk
    expect(result.rows).toHaveLength(5)
    expect(result.rows.filter((row) => row.lat === null && row.lon === null)).toHaveLength(1)
    for (const row of result.rows) {
      expect(containsZoneCoord(row, [ZONE])).toBe(false)
    }
  })

  it('query_graph scrubs whole-node rows too', async () => {
    const result = (await call(
      'query_graph',
      { cypher: `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(g:Geo) RETURN g`, params: { tripId: TRIP } },
      ownerClient,
    )) as { rows: unknown[] }
    expect(result.rows).toHaveLength(5) // S5: the in-zone node survives, coords nulled
    expect(containsZoneCoord(result.rows, [ZONE])).toBe(false)
  })

  it('query_graph keeps a hidden trip’s day keys, live status and name from the owner', async () => {
    // A hidden trip on dates no other seeded trip covers, and a finished
    // visible trip, both through the real writer. A hidden trip is withheld
    // from the owner too, and the owner's server runs the real harvest of
    // the hidden subgraph against the graph.
    const hiddenTrip = `test-mcp-hidden-${randomUUID()}`
    const doneTrip = `test-mcp-done-${randomUUID()}`
    const after = (start: string, sec: number): string =>
      new Date(Date.parse(start) + sec * 1000).toISOString()
    const hiddenAt = (sec: number): string => after('2026-08-20T17:00:00.000Z', sec)
    const doneAt = (sec: number): string => after('2026-05-01T17:00:00.000Z', sec)
    const events = [
      makeEnvelope({
        eventId: eid(9200),
        type: 'trip_start',
        tripId: hiddenTrip,
        createdAt: hiddenAt(0),
        tzOffsetMin: -480,
        text: 'Hidden MCP trip',
      }),
      makeEnvelope({
        eventId: eid(9201),
        type: 'location',
        tripId: hiddenTrip,
        createdAt: hiddenAt(60),
        tzOffsetMin: -480,
        meta: { lat: 34.05, lon: -118.24 },
      }),
      makeEnvelope({
        eventId: eid(9202),
        type: 'trip_start',
        tripId: doneTrip,
        createdAt: doneAt(0),
        text: 'Finished MCP trip',
      }),
      makeEnvelope({ eventId: eid(9203), type: 'trip_end', tripId: doneTrip, createdAt: doneAt(3600) }),
    ]
    const ports = harness.makePorts()
    for (const envelope of events) expect(await writeEnvelope(envelope, ports)).toBe('graphed')
    const owner = createWosMcpServer({
      graph: harness.graph,
      zones: { load: async () => [ZONE] },
      deletedEvents: noDeletes,
      hiddenTrips: hiddenTripsFor('owner', ledgerOf([[hiddenTrip, 'hidden']])),
      presign: async (s3Key) => `https://assets.test/${s3Key}`,
      role: 'owner',
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await owner.connect(serverTransport)
    const hiddenOwnerClient = new Client({ name: 'int-test-hidden-owner', version: '0.0.0' })
    await hiddenOwnerClient.connect(clientTransport)
    const rows = async (cypher: string): Promise<Record<string, unknown>[]> => {
      const result = (await hiddenOwnerClient.callTool({
        name: 'query_graph',
        arguments: { cypher },
      })) as CallToolResult
      expect(result.isError, JSON.stringify(result.content)).toBeFalsy()
      const text = (result.content[0] as { text: string }).text
      return (JSON.parse(text) as { rows: Record<string, unknown>[] }).rows
    }
    try {
      const days = await rows('MATCH (d:Day) RETURN d.key AS key, d.tz AS tz')
      const keys = days.map((row) => String(row.key))
      expect(keys).toContain(`${doneTrip}#2026-05-01`)
      expect(keys.filter((key) => key.startsWith(`${hiddenTrip}#`))).toEqual([])

      // TRIP is live too, so its row drops with the hidden trip's
      const statuses = await rows('MATCH (t:Trip) RETURN t.status AS status, t.tz AS tz')
      expect(statuses.map((row) => row.status)).toContain('archived')
      expect(statuses.map((row) => row.status)).not.toContain('live')

      const names = (await rows('MATCH (t:Trip) RETURN t.name AS name')).map((row) => row.name)
      expect(names).toContain('Finished MCP trip')
      expect(names).not.toContain('Hidden MCP trip')
    } finally {
      await hiddenOwnerClient.close()
      await owner.close()
      await harness.graph.transaction(async (run) => {
        for (const tripId of [hiddenTrip, doneTrip]) {
          await run(
            `MATCH (t:Trip {tripId:$tripId}) OPTIONAL MATCH (t)-[:INCLUDES]->(e:Event)
             DETACH DELETE t, e`,
            { tripId },
          )
          await run(`MATCH (d:Day) WHERE d.key STARTS WITH $prefix DETACH DELETE d`, { prefix: `${tripId}#` })
        }
      })
    }
  })

  it('where_at leaves a hidden or deleted trip out for the owner too', async () => {
    // Its rows name no trip, so its queries alone keep one out.
    const trip = `test-mcp-withheld-${randomUUID()}`
    const noon = '2026-08-21T12:00:00.000Z'
    const start = makeEnvelope({ eventId: eid(9204), type: 'trip_start', tripId: trip, createdAt: noon, text: 'Withheld' })
    const fix = makeEnvelope({
      eventId: eid(9205), type: 'location', tripId: trip, createdAt: noon, meta: { lat: 34.05, lon: -118.24 },
    })
    const ports = harness.makePorts()
    /** The trip's events in the owner's answer, while the ledger withholds the trip for this reason. */
    const answered = async (reason: WithheldReason | null): Promise<unknown[]> => {
      const { client: owner, close } = await connectAs('owner', ledgerOf([[trip, reason]]))
      try {
        const { nearestFix, nearbyEvents } = (await call('where_at', { iso_time: noon }, owner)) as WhereAt
        const ids = [nearestFix?.eventId, ...nearbyEvents.map((event) => event.eventId)]
        return ids.filter((id) => id === start.eventId || id === fix.eventId)
      } finally {
        await close()
      }
    }
    try {
      for (const envelope of [start, fix]) expect(await writeEnvelope(envelope, ports)).toBe('graphed')
      expect(await answered(null)).toEqual([fix.eventId, start.eventId, fix.eventId])
      expect(await answered('hidden')).toEqual([])
      expect(await answered('deleted')).toEqual([])
    } finally {
      await deleteTrip(trip)
    }
  })

  it('a trip the ledger scan does not know reaches the owner and no other tier', async () => {
    // A trip in the graph whose STATE row is not in the cached scan, as in the
    // minute after its trip_start. where_at's filter runs in its own query.
    const newTrip = `test-mcp-new-${randomUUID()}`
    const newAt = (sec: number): string =>
      new Date(Date.parse('2026-09-10T17:00:00.000Z') + sec * 1000).toISOString()
    const fix = eid(9211)
    const events = [
      makeEnvelope({ eventId: eid(9210), type: 'trip_start', tripId: newTrip, createdAt: newAt(0), text: 'New MCP trip' }),
      makeEnvelope({ eventId: fix, type: 'location', tripId: newTrip, createdAt: newAt(60), meta: { lat: 47.6, lon: -122.33 } }),
    ]
    const ports = harness.makePorts()
    for (const envelope of events) expect(await writeEnvelope(envelope, ports)).toBe('graphed')
    const ledger = ledgerOf([[TRIP, null]]) // knows TRIP only
    const friend = await connectAs('friend', ledger)
    const owner = await connectAs('owner', ledger)
    try {
      const tripIds = async (via: Client) =>
        ((await call('list_trips', {}, via)) as { trips: { tripId: string }[] }).trips.map((t) => t.tripId)
      expect(await tripIds(friend.client)).toEqual([TRIP])
      expect(await tripIds(owner.client)).toContain(newTrip)

      const asFriend = (await call('where_at', { iso_time: newAt(60) }, friend.client)) as WhereAt
      expect(asFriend.nearestFix?.eventId).not.toBe(fix)
      expect(asFriend.nearbyEvents.map((e) => e.eventId)).not.toContain(fix)
      const asOwner = (await call('where_at', { iso_time: newAt(60) }, owner.client)) as WhereAt
      expect(asOwner.nearestFix?.eventId).toBe(fix)

      expect((await callRaw('get_trip', { tripId: newTrip }, friend.client)).isError).toBe(true)
      expect((await callRaw('get_trip', { tripId: newTrip }, owner.client)).isError).toBeFalsy()
    } finally {
      await friend.close()
      await owner.close()
      await deleteTrip(newTrip)
    }
  })

  it('a friend server built without the list of trips friends may see withholds every trip', async () => {
    // where_at and graph://stats filter trips in their own queries, here with
    // an empty list. The owner's answers show what the friend's leave out.
    const friendServer = createWosMcpServer({
      graph: harness.graph,
      zones: { load: async () => [ZONE] },
      deletedEvents: noDeletes,
      hiddenTrips: { load: async () => new Set<string>() },
      presign: async (s3Key) => `https://assets.test/${s3Key}`,
      role: 'friend',
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await friendServer.connect(serverTransport)
    const friend = new Client({ name: 'int-test-friend-without-list', version: '0.0.0' })
    await friend.connect(clientTransport)
    const seeded = new Set<string>(Object.values(E))
    try {
      expect(((await call('list_trips', {}, friend)) as { trips: unknown[] }).trips).toEqual([])

      const asOwner = (await call('where_at', { iso_time: at(120) }, ownerClient)) as WhereAt
      expect(seeded.has(asOwner.nearestFix?.eventId ?? '')).toBe(true)
      const asFriend = (await call('where_at', { iso_time: at(120) }, friend)) as WhereAt
      expect(seeded.has(asFriend.nearestFix?.eventId ?? '')).toBe(false)
      expect(asFriend.nearbyEvents.filter((event) => seeded.has(event.eventId))).toEqual([])

      const ownerStats = await readStats(ownerClient)
      expect(ownerStats.nodes.map((row) => row.label)).toContain('Trip')
      expect(ownerStats.edges.map((row) => row.type)).toContain('INCLUDES')
      const friendStats = await readStats(friend)
      expect(friendStats.nodes.map((row) => row.label)).not.toContain('Trip')
      expect(friendStats.edges.map((row) => row.type)).not.toContain('INCLUDES')
    } finally {
      await friend.close()
      await friendServer.close()
    }
  })

  describe('events outside every trip', () => {
    const outsideAt = (sec: number): string =>
      new Date(Date.parse('2026-12-01T17:00:00.000Z') + sec * 1000).toISOString()
    // more decimals than the homepage keeps, as the phone sends them
    const place = { lat: 48.51234567891, lon: -123.01234567891 }
    /**
     * An event of every type the graph holds outside trips, a smoke-test note,
     * and two replies whose REPLIES_TO edge has one end that friends do not
     * get: the question is the AI chat, or the reply is a smoke-test event.
     */
    const kinds: Partial<Envelope>[] = [
      { type: 'location', meta: place },
      { type: 'location_stream', meta: place },
      { type: 'sensor_snapshot' },
      { type: 'bluetooth' },
      { type: 'llm_exchange', text: 'thinking aloud', meta: place },
      { type: 'stay', meta: { ...place, durationMin: 20 } },
      { type: 'note', text: '@bot why? '.repeat(25), meta: { ...place, alt: 12.5 } },
      { type: 'bot_reply', text: 'Tide tables. '.repeat(20), meta: { replyTo: eid(9256) } },
      { type: 'note', text: 'at home', meta: INSIDE },
      { type: 'photo', meta: { ...place, s3Key: 'assets/outside/pier.jpg', mime: 'image/jpeg' } },
      { type: 'audio', meta: { s3Key: 'assets/outside/voice.m4a', mime: 'audio/mp4', transcript: 'a voice' } },
      { type: 'video', text: 'ferry', meta: { ...place, importedAt: outsideAt(0), chapter: true } },
      { type: 'workout', text: 'a swim', meta: { ...place, activityType: 'swimming' } },
      { type: 'note', text: 'wos smoke test', meta: { smoke: true } },
      { type: 'bot_reply', text: 'So it seems.', meta: { replyTo: eid(9254) } },
      { type: 'bot_reply', text: 'wos smoke reply', meta: { smoke: true, replyTo: eid(9256) } },
    ]
    const outside = kinds.map((kind, i) =>
      makeEnvelope({ eventId: eid(9250 + i), tripId: null, createdAt: outsideAt(i * 60), ...kind }),
    )
    const outsideIds = outside.map((event) => event.eventId)

    type Shown = Record<'eventId' | 'type' | 'createdAt' | 'text' | 'lat' | 'lon', unknown>
    type WhereAt = { nearestFix: { eventId: string } | null; nearbyEvents: (Shown & { dtSec: unknown })[] }
    const secondsBetween = (a: string, b: string): number => Math.abs(Date.parse(a) - Date.parse(b)) / 1000

    const removeOutside = () =>
      harness.graph.transaction(async (run) => {
        await run('MATCH (e:Event) WHERE e.eventId IN $ids DETACH DELETE e', { ids: outsideIds })
      })

    beforeAll(async () => {
      const ports = harness.makePorts()
      for (const envelope of outside) expect(await writeEnvelope(envelope, ports)).toBe('graphed')
    })

    afterAll(async () => {
      if (harness) await removeOutside()
    })

    /** The strays that the homepage shows of these events, from the file its publisher writes, oldest first. */
    const homepageStrays = async (): Promise<Shown[]> => {
      const writer = memoryWebWriter()
      await publishAtlasStrays({
        strays: createGraphStraySource(harness.graph),
        loadZones: async () => [ZONE],
        assets: { publishPhoto: async () => null },
        writer,
      })
      const { strays } = atlasSchema.parse(writer.files.get(ATLAS_KEY))
      return strays
        .filter(({ eventId }) => outsideIds.includes(eventId))
        .map(({ eventId, type, t, text, coords }) => ({
          eventId, type, createdAt: t, text, lat: coords?.[1] ?? null, lon: coords?.[0] ?? null,
        }))
    }

    it.each(['friend', 'public'] as const)('the %s tier gets the homepage’s strays, as the homepage shows them', async (role) => {
      const strays = await homepageStrays()
      expect(strays).toHaveLength(8) // of the 16: the types that publish, less the smoke test's two
      const { client: caller, close } = await connectAs(role, showsTrip)
      try {
        const nearby = new Map<unknown, Shown>()
        const opened: Shown[] = []
        for (const { eventId, createdAt } of outside) {
          const { nearestFix, nearbyEvents } = (await call('where_at', { iso_time: createdAt }, caller)) as WhereAt
          expect(nearestFix?.eventId).toBe(E.loc3) // months away, and in a visible trip
          for (const { dtSec, ...event } of nearbyEvents) {
            expect(dtSec).toBe(secondsBetween(event.createdAt as string, createdAt))
            nearby.set(event.eventId, event)
          }
          const detail = await callRaw('get_event', { eventId }, caller)
          const text = (detail.content[0] as { text: string }).text
          if (detail.isError) expect(text).toBe(`no event ${eventId} is available`)
          else opened.push((JSON.parse(text) as { event: Shown }).event)
        }
        expect(opened).toEqual(strays)
        const near = [...nearby.values()].filter((event) => outsideIds.includes(event.eventId as string))
        expect(near.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))).toEqual(strays)
      } finally {
        await close()
      }
    })

    it('the owner gets all of them whole, and the nearest fix also from outside a trip', async () => {
      for (const { eventId, createdAt, text, meta } of outside) {
        const { event } = (await call('get_event', { eventId }, ownerClient)) as { event: Record<string, unknown> }
        expect(event).toMatchObject({ eventId, ...(text === null ? {} : { text }) })
        expect(event.transcript).toBe(meta.transcript)
        if (meta.smoke === true) continue // where_at leaves it out on every tier
        const { nearbyEvents } = (await call('where_at', { iso_time: createdAt }, ownerClient)) as WhereAt
        expect(nearbyEvents[0]).toMatchObject({ eventId, text })
      }
      const { nearestFix } = (await call('where_at', { iso_time: outsideAt(0) }, ownerClient)) as WhereAt
      expect(nearestFix?.eventId).toBe(outsideIds[0])
    })

    it('graph://stats counts the strays alone for a friend, each by its type, and every event for the owner', async () => {
      // With Geo among them, the counts would tell that a zone hides the place of one stray.
      const { client: friend, close } = await connectAs('friend', showsTrip)
      try {
        const before = { friend: await countsOf(friend), owner: await countsOf(ownerClient) }
        await removeOutside()
        expect(beyond(before.friend, await countsOf(friend))).toEqual({
          Event: 8, Note: 2, Reply: 2, Photo: 1, Audio: 1, Video: 1, Workout: 1, REPLIES_TO: 1,
        })
        expect(beyond(before.owner, await countsOf(ownerClient))).toMatchObject({
          Event: 16, Note: 3, Reply: 3, Location: 2, Llm: 1, Stay: 1, Synthetic: 2, Geo: 9, Imported: 1, REPLIES_TO: 3,
        })
      } finally {
        await close()
      }
    })
  })

  it.each([
    { trip: 'a held trip', reason: 'held' as const, base: 9220 },
    { trip: 'a held trip the ledger scan has no row for yet', reason: undefined, base: 9230 },
  ])('graph://stats leaves out $trip for the friend tier, and the owner counts it', async ({ reason, base }) => {
    // With no reason, the ledger scan has no STATE row for the trip, as in
    // the minute after its trip_start.
    const heldTrip = `test-mcp-held-${randomUUID()}`
    const heldAt = (sec: number): string =>
      new Date(Date.parse('2026-10-01T17:00:00.000Z') + sec * 1000).toISOString()
    const events = [
      makeEnvelope({
        eventId: eid(base),
        type: 'trip_start',
        tripId: heldTrip,
        createdAt: heldAt(0),
        text: 'Held MCP trip',
        meta: { publishWhileLive: false },
      }),
      makeEnvelope({
        eventId: eid(base + 1),
        type: 'location',
        tripId: heldTrip,
        createdAt: heldAt(60),
        meta: { lat: 45.5, lon: -122.68 },
      }),
      makeEnvelope({ eventId: eid(base + 2), type: 'note', tripId: heldTrip, createdAt: heldAt(90), text: 'held note' }),
      makeEnvelope({
        eventId: eid(base + 3),
        type: 'location',
        tripId: heldTrip,
        createdAt: heldAt(86_400), // the next day
        meta: { lat: 45.51, lon: -122.68 },
      }),
    ]
    const ledger = ledgerOf([[TRIP, null], ...(reason ? [[heldTrip, reason] as [string, WithheldReason]] : [])])
    const friend = await connectAs('friend', ledger)
    const owner = await connectAs('owner', ledger)
    const friendOnceReleased = await connectAs('friend', ledgerOf([[TRIP, null], [heldTrip, null]]))
    try {
      const before = { friend: await countsOf(friend.client), owner: await countsOf(owner.client) }
      expect(before.friend.Event).toBeGreaterThan(0)
      const ports = harness.makePorts()
      for (const envelope of events) expect(await writeEnvelope(envelope, ports)).toBe('graphed')
      expect(await countsOf(friend.client)).toEqual(before.friend)
      const share = beyond(await countsOf(owner.client), before.owner)
      expect(share).toMatchObject({ Trip: 1, Day: 2, Event: 4, Geo: 2, INCLUDES: 4, COVERS: 2, NEXT: 4, TRACK: 1 })
      // A trip that friends may see counts for them as it does for the owner.
      expect(beyond(await countsOf(friendOnceReleased.client), before.friend)).toEqual(share)
    } finally {
      await friend.close()
      await owner.close()
      await friendOnceReleased.close()
      await deleteTrip(heldTrip)
    }
  })

  it('a friend’s graph://stats holds still while a node of a held trip is deleted during the read', async () => {
    // The owner deletes a held note while a friend's counts are read: the
    // graph below deletes it as soon as the first count query answers.
    const heldTrip = `test-mcp-held-${randomUUID()}`
    const heldAt = (sec: number): string =>
      new Date(Date.parse('2026-11-01T17:00:00.000Z') + sec * 1000).toISOString()
    const note = eid(9243)
    const known = await harness.graph.read('MATCH (t:Trip) RETURN t.tripId AS tripId')
    const ledger = ledgerOf([
      ...known.map((row): [string, null] => [row.tripId as string, null]),
      [heldTrip, 'held'],
    ])
    const ports = harness.makePorts()
    const events = [
      makeEnvelope({
        eventId: eid(9241),
        type: 'trip_start',
        tripId: heldTrip,
        createdAt: heldAt(0),
        text: 'Held MCP trip',
        meta: { publishWhileLive: false },
      }),
      makeEnvelope({
        eventId: eid(9242),
        type: 'location',
        tripId: heldTrip,
        createdAt: heldAt(60),
        meta: { lat: 45.5, lon: -122.68 },
      }),
      makeEnvelope({ eventId: note, type: 'note', tripId: heldTrip, createdAt: heldAt(90), text: 'held note' }),
    ]
    for (const envelope of events) expect(await writeEnvelope(envelope, ports)).toBe('graphed')
    let deleteNote: (() => Promise<void>) | undefined
    const graph: WosMcpDeps['graph'] = {
      read: async (cypher, params) => {
        const rows = await harness.graph.read(cypher, params)
        const remove = cypher.includes('labels(') ? deleteNote : undefined
        if (remove) {
          deleteNote = undefined
          await remove()
        }
        return rows
      },
    }
    const friend = await connectAs('friend', ledger, graph)
    try {
      const steady = await readStats(friend.client)
      deleteNote = async () => {
        await harness.graph.transaction(async (run) => {
          await run(`MATCH (e:Event {eventId:$id}) DETACH DELETE e`, { id: note })
        })
      }
      expect(await readStats(friend.client)).toEqual(steady)
      expect(deleteNote, 'the note was deleted during the read').toBeUndefined()
    } finally {
      await friend.close()
      await deleteTrip(heldTrip)
    }
  })

  it('resources: graph://schema and graph://stats', async () => {
    const schema = await client.readResource({ uri: 'graph://schema' })
    const schemaText = (schema.contents[0] as { text: string }).text
    expect(schemaText).toContain('ORDER BY e.t, e.seq')
    expect(schemaText).toContain('TRACK')
    expect(schemaText).toContain('endT')
    expect(schemaText).toContain('tzOffsetMin')

    const stats = await client.readResource({ uri: 'graph://stats' })
    const parsed = JSON.parse((stats.contents[0] as { text: string }).text) as {
      nodes: { label: string; count: number }[]
      edges: { type: string; count: number }[]
    }
    expect(parsed.nodes.find((row) => row.label === 'Trip')?.count).toBeGreaterThanOrEqual(1)
    expect(parsed.edges.find((row) => row.type === 'INCLUDES')?.count).toBeGreaterThanOrEqual(8)
  })

  it('prompts: all eight §12 templates are served', async () => {
    const { prompts } = await client.listPrompts()
    expect(prompts.map((prompt) => prompt.name).sort()).toEqual([
      'best-photo-of-day',
      'latest-capture',
      'longest-dwell',
      'nature-documentary',
      'noir-detective',
      'quiz-me',
      'sixty-second-recap',
      'where-is-mike-now',
    ])
    const recap = await client.getPrompt({ name: 'sixty-second-recap' })
    expect((recap.messages[0]?.content as { text: string }).text).toContain('60-second recap')
    const doc = await client.getPrompt({ name: 'nature-documentary', arguments: { day: '2026-06-02' } })
    expect((doc.messages[0]?.content as { text: string }).text).toContain('2026-06-02')
  })

  it('ACCEPTANCE §7.4: no output ever contains battery, idfv, or a zone-interior coordinate', async () => {
    const sweeps: [string, Record<string, unknown>, Client?][] = [
      ['list_trips', {}],
      ['get_trip', { tripId: TRIP }],
      ['get_route', { tripId: TRIP }],
      ['get_timeline', { tripId: TRIP, limit: 200 }],
      ['get_stays', { tripId: TRIP }],
      ['get_event', { eventId: E.photo }],
      ['get_event', { eventId: E.noteOutside }],
      ['where_at', { iso_time: at(120) }],
      ['query_graph', { cypher: 'MATCH (e:Event) RETURN e' }, ownerClient],
      ['query_graph', { cypher: 'MATCH (g:Geo) RETURN g.lat AS lat, g.lon AS lon, g.eventId AS eventId' }, ownerClient],
    ]
    for (const [name, args, via] of sweeps) {
      const result = await callRaw(name, args, via)
      const text = JSON.stringify(result.content)
      expect(text, `${name} leaked device metadata`).not.toMatch(/battery|idfv/i)
      const first = result.content?.[0]
      if (!result.isError && first?.type === 'text') {
        const parsed = JSON.parse(first.text) as unknown
        expect(containsZoneCoord(parsed, [ZONE]), `${name} leaked a zone-interior coordinate`).toBe(
          false,
        )
      }
    }
  })

  it('over the λ handler, query_graph answers the owner token, scrubbed, and no anonymous caller', async () => {
    // The full wire path with WOS_MCP_PUBLIC on: POST /mcp through the
    // Function URL adapter, query_graph against the real graph. A stranger
    // gets the SDK's unknown-tool error; the owner gets rows in which the
    // zone-interior position still does not exist.
    const ownerToken = 'test-owner-token'
    const handler = createMcpHandler({
      loadTokens: async () => [{ hash: hashToken(ownerToken), role: 'owner' }],
      createServer: createRoleServerFactory({
        graph: harness.graph,
        zones: { load: async () => [ZONE] },
        ledger: showsTrip,
        presign: async (s3Key) => `https://assets.test/${s3Key}`,
      }),
      publicAccess: true,
      log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    })
    const request = (headers: Record<string, string>) => ({
      version: '2.0',
      routeKey: '$default',
      rawPath: '/mcp',
      rawQueryString: '',
      headers: {
        host: 'travel.michaelwheeler.ai',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
      },
      requestContext: {
        accountId: 'anonymous',
        apiId: 'cf',
        domainName: 'travel.michaelwheeler.ai',
        domainPrefix: 'travel',
        http: {
          method: 'POST',
          path: '/mcp',
          protocol: 'HTTP/1.1',
          sourceIp: '198.51.100.9',
          userAgent: 'int-test',
        },
        requestId: 'req-int',
        routeKey: '$default',
        stage: '$default',
        time: '',
        timeEpoch: 0,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: {
          name: 'query_graph',
          arguments: {
            cypher:
              'MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(g:Geo) RETURN g.lat AS lat, g.lon AS lon',
            params: { tripId: TRIP },
          },
        },
      }),
      isBase64Encoded: false,
    }) as APIGatewayProxyEventV2
    type Rpc = { result: { isError?: boolean; content: { type: string; text: string }[] } }

    const anonymous = await handler(request({}))
    expect(anonymous.statusCode).toBe(200)
    const refused = JSON.parse(anonymous.body ?? 'null') as Rpc
    expect(refused.result.isError).toBe(true)
    expect(refused.result.content[0]!.text).toContain('Tool query_graph not found')

    const owner = await handler(request({ authorization: `Bearer ${ownerToken}` }))
    expect(owner.statusCode).toBe(200)
    const rpc = JSON.parse(owner.body ?? 'null') as Rpc
    expect(rpc.result.isError).toBeFalsy()
    const parsed = JSON.parse(rpc.result.content[0]!.text) as { rowCount: number; rows: unknown[] }
    // S5: 5 Geo rows, the zone-interior one a coordinate-less husk — the
    // real position never leaves
    expect(parsed.rows).toHaveLength(5)
    expect(containsZoneCoord(parsed.rows, [ZONE])).toBe(false)
  })
})
