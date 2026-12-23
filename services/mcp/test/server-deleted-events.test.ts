import { describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { DeletedEventSource } from '../src/deletedEvents.js'
import { createWosMcpServer, type WosRole } from '../src/server.js'
import { noDeletes } from './ledger.js'

/**
 * How the tools use the list of deleted nodes: they answer nothing while it is
 * unknown, read the graph as before when it is empty, and `query_graph` drops
 * the rows that carry a value of one. What a deleted event takes with it runs
 * against Neo4j in server-deleted-events.int.test.ts.
 */

type Row = Record<string, unknown>

const TRIP = 'test-kept-1'
const HIDDEN = 'test-hidden-1'
const PHOTO = {
  eventId: '0197d2a6-0000-4000-8000-0000000000aa',
  type: 'photo',
  createdAt: '2026-08-20T15:00:00.000Z',
  t: Date.parse('2026-08-20T15:00:00.000Z'),
  seq: 'a',
  text: 'a photo somebody deleted',
  lat: 47.6,
  lon: -122.33,
  s3Key: 'assets/deleted/photo.jpg',
  mime: 'image/jpeg',
}

/** Whether this is the query the owner gave `query_graph`. */
const isOwnersQuery = (cypher: string): boolean => cypher.startsWith('MATCH (x:Event)')

/** A graph with one trip and the photo, told apart by a fragment of each tool's query. */
const rowsFor = (cypher: string): Row[] => {
  // query_graph's reads of smoke-test nodes and of the hidden trip's values: none
  if (cypher.includes('(e:Synthetic)') || cypher.includes('properties(t) AS trip')) return []
  if (isOwnersQuery(cypher)) return QUERIED
  if (cypher.includes('AS eventCount')) {
    return [{ tripId: TRIP, name: 'Kept', status: 'live', eventCount: 1, km: 0.4 }]
  }
  if (cypher.includes('t.summary AS summary')) {
    return [{ tripId: TRIP, name: 'Kept', status: 'live', summary: 'as stored', tz: null }]
  }
  if (cypher.includes('sum(tr.meters) / 1000.0 AS km')) return [{ km: 0.4 }]
  if (cypher.includes('properties(e) AS event')) {
    return [{ event: PHOTO, labels: ['Event', 'Photo', 'Geo'], atLat: null, atLon: null, tripId: TRIP }]
  }
  if (cypher.includes('labels(e)') || cypher.includes('AS date')) return []
  return [{ ...PHOTO, dtSec: 0 }]
}

/** What the owner's query matches: the photo, under names the query chose, and events that remain. */
const QUERIED: Row[] = [
  { id: PHOTO.eventId },
  { caption: PHOTO.text },
  { north: PHOTO.lat },
  { whole: PHOTO },
  { ids: ['0197d2a6-0000-4000-8000-0000000000bb', PHOTO.eventId] },
  { id: '0197d2a6-0000-4000-8000-0000000000bb', caption: 'still here' },
]

async function withServer<T>(
  role: WosRole,
  deletedEvents: DeletedEventSource,
  run: (call: (name: string, args?: Row) => Promise<CallToolResult>, reads: string[], presigned: string[]) => Promise<T>,
  onRead: (cypher: string) => void = () => {},
): Promise<T> {
  const reads: string[] = []
  const presigned: string[] = []
  const server = createWosMcpServer({
    graph: {
      read: async (cypher) => {
        reads.push(cypher)
        onRead(cypher)
        return rowsFor(cypher)
      },
    },
    zones: { load: async () => [] },
    hiddenTrips: {
      load: async () => new Set([HIDDEN]),
      visible: async () => new Set([TRIP]),
    },
    deletedEvents,
    presign: async (key) => {
      presigned.push(key)
      return `https://stub/${key}`
    },
    log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    role,
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: 'deleted-events-test', version: '0.0.0' })
  await client.connect(clientTransport)
  try {
    return await run(
      async (name, args = {}) => (await client.callTool({ name, arguments: args })) as CallToolResult,
      reads,
      presigned,
    )
  } finally {
    await client.close()
    await server.close()
  }
}

const QUERY: [string, Row] = ['query_graph', { cypher: 'MATCH (x:Event) RETURN x.eventId AS id' }]

const TOOLS: [string, Row][] = [
  ['list_trips', {}],
  ['get_trip', { tripId: TRIP }],
  ['get_route', { tripId: TRIP }],
  ['get_timeline', { tripId: TRIP }],
  ['get_stays', { tripId: TRIP }],
  ['get_event', { eventId: PHOTO.eventId }],
  ['where_at', { iso_time: PHOTO.createdAt }],
]

describe.each(['owner', 'friend', 'public'] as const)('deleted events, %s tier', (role) => {
  it.each(TOOLS)('%s fails while it cannot tell what is deleted', async (tool, args) => {
    const failing = { load: async () => Promise.reject(new Error('throttled')) }
    await withServer(role, failing, async (call, _, presigned) => {
      const result = await call(tool, args)
      expect(result.isError).toBe(true)
      expect(result.content).toEqual([{ type: 'text', text: 'throttled' }])
      expect(presigned).toEqual([])
    })
    // the graph would have answered
    await withServer(role, noDeletes, async (call) => {
      expect((await call(tool, args)).isError).toBeFalsy()
    })
  })

  it('a hidden trip is turned away before the lookup', async () => {
    const load = vi.fn().mockResolvedValue([])
    await withServer(role, { load }, async (call, reads) => {
      for (const [tool, args] of TOOLS) if ('tripId' in args) await call(tool, { ...args, tripId: HIDDEN })
      expect(load).not.toHaveBeenCalled()
      expect(reads).toEqual([])
    })
  })

  it('with nothing deleted, a trip keeps its stored distance and summary and costs no query more', async () => {
    await withServer(role, noDeletes, async (call, reads) => {
      const json = (result: CallToolResult) => JSON.parse((result.content[0] as { text: string }).text) as Row
      expect(json(await call('list_trips')).trips).toEqual([
        { tripId: TRIP, name: 'Kept', status: 'live', eventCount: 1, km: 0.4 },
      ])
      expect(reads).toHaveLength(1)
      expect(json(await call('get_trip', { tripId: TRIP }))).toMatchObject({ km: 0.4, summary: 'as stored' })
      expect(reads).toHaveLength(5) // the trip, its labels, its days and its track
    })
  })
})

describe('query_graph and deleted events', () => {
  const deleted: DeletedEventSource = {
    load: async () => [{ eventId: PHOTO.eventId, tripId: TRIP, properties: PHOTO }],
  }

  it('drops every row that carries the id or a stored value of one, without another query', async () => {
    await withServer('owner', deleted, async (call, reads) => {
      const result = await call(...QUERY)
      expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual({
        rowCount: 1,
        rows: [{ id: '0197d2a6-0000-4000-8000-0000000000bb', caption: 'still here' }],
      })
      // the caller's query between two reads of the hidden trip, and the smoke-test nodes
      expect(reads).toHaveLength(4)
    })
  })

  it('drops the rows of an event that leaves the graph as soon as the query has read it', async () => {
    let inGraph = true
    const source: DeletedEventSource = { load: async () => (inGraph ? deleted.load() : []) }
    await withServer(
      'owner',
      source,
      async (call) => {
        const result = await call(...QUERY)
        expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual({
          rowCount: 1,
          rows: [{ id: '0197d2a6-0000-4000-8000-0000000000bb', caption: 'still here' }],
        })
      },
      (cypher) => {
        if (isOwnersQuery(cypher)) inGraph = false
      },
    )
  })

  it('returns every row when nothing is deleted', async () => {
    await withServer('owner', noDeletes, async (call) => {
      const result = await call(...QUERY)
      expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual({
        rowCount: QUERIED.length,
        rows: QUERIED,
      })
    })
  })

  it('fails while it cannot tell what is deleted, without running the query', async () => {
    const failing = { load: async () => Promise.reject(new Error('throttled')) }
    await withServer('owner', failing, async (call, reads) => {
      const result = await call(...QUERY)
      expect(result.isError).toBe(true)
      expect(result.content).toEqual([{ type: 'text', text: 'throttled' }])
      expect(reads).toEqual([])
    })
  })
})
