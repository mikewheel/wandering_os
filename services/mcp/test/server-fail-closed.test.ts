import { describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { Logger } from '@wos/shared'
import type { HiddenTripSource } from '../src/hiddenTrips.js'
import { createWosMcpServer, type WosMcpDeps, type WosRole } from '../src/server.js'
import { noDeletes } from './ledger.js'

/**
 * Friends and anonymous callers see only the trips on the list that
 * `hiddenTripsFor` supplies as `visible()`. A server built for them, or for no
 * role, from a trip source without that list withholds every trip: each tool
 * and graph://stats answer as for a graph without the trip, and each read of
 * the trips logs a warning. The owner's server
 * gets no list and sees every trip that is not hidden.
 */

const TRIP = 'test-listed-1'

const trip = {
  tripId: TRIP,
  name: 'Listed trip · Jul 2026',
  startedAt: '2026-07-10T09:00:00.000Z',
  endedAt: '2026-07-12T18:00:00.000Z',
  status: 'archived',
  summary: null,
  tz: -240,
}
const note = {
  eventId: 'e-listed-1',
  type: 'note',
  createdAt: '2026-07-10T12:00:00.000Z',
  text: 'a note of the listed trip',
  lat: 40.7,
  lon: -74,
  t: Date.parse('2026-07-10T12:00:00.000Z'),
  seq: 'a',
}

/** The counts of the whole graph, which holds the trip and nothing else. */
const NODES = [
  { label: 'Event', count: 1 },
  { label: 'Note', count: 1 },
  { label: 'Trip', count: 1 },
]
const EDGES = [{ type: 'INCLUDES', count: 1 }]

type Graph = WosMcpDeps['graph']
type Params = Record<string, unknown>

/** Whether a query that filters trips in Cypher, as where_at and graph://stats do, keeps the trip. */
const keeps = (params: Params): boolean => {
  const hidden = (params.hidden as string[] | undefined) ?? []
  const visible = params.visible as string[] | null | undefined
  return !hidden.includes(TRIP) && (visible == null || visible.includes(TRIP))
}

/** A graph holding the trip, answering each query told apart by a fragment of its Cypher. */
const tripGraph: Graph = {
  async read(cypher, params = {}) {
    if (cypher.includes('(e:Synthetic)')) return [] // query_graph's read of smoke-test nodes: none
    // graph://stats: the owner's queries count the whole graph, the others filter trips
    const counted = !cypher.includes('$hidden') || keeps(params)
    if (cypher.includes('labels(n)')) return counted ? NODES : []
    if (cypher.includes('type(r)')) return counted ? EDGES : []
    if (cypher.includes('$hidden')) return keeps(params) ? [{ ...note, dtSec: 0 }] : [] // where_at
    if (cypher.includes('AS eventCount')) return [{ ...trip, eventCount: 1, km: 0.4 }]
    if (cypher.includes('t.summary AS summary')) return params.tripId === TRIP ? [trip] : []
    if (cypher.includes('UNWIND labels(e)')) return [{ label: 'Note', count: 1 }]
    if (cypher.includes('d.date AS date, events')) return [{ date: '2026-07-10', events: 1 }]
    if (cypher.includes('sum(tr.meters) / 1000.0 AS km')) return [{ km: 0.4 }]
    if (cypher.includes('WITH g ORDER BY g.t, g.seq')) {
      return [
        { lat: 40.7, lon: -74 },
        { lat: 40.71, lon: -74.01 },
      ]
    }
    if (cypher.includes('$afterT')) return [note]
    if (cypher.includes('(s:Stay)')) {
      return [{ eventId: 's-listed-1', lat: 40.7, lon: -74, startedAt: note.createdAt, durationMin: 30, text: null, nearbyEvents: 1 }]
    }
    if (cypher.includes('properties(e) AS event')) {
      return [{ event: note, labels: ['Event', 'Note'], atLat: null, atLon: null, tripId: TRIP }]
    }
    return [{ name: trip.name }] // query_graph's own query
  },
}

/** The same graph without the trip. */
const emptyGraph: Graph = { read: async () => [] }

/** A trip source without the list of trips the caller may see, which hides nothing. */
const withoutList: HiddenTripSource = { load: async () => new Set() }
/** The same source with the trip on the list. */
const withList: HiddenTripSource = { ...withoutList, visible: async () => new Set([TRIP]) }

type Tool = { name: string; args: Record<string, unknown> }

/** The tools every tier has. */
const TOOLS: Tool[] = [
  { name: 'list_trips', args: {} },
  { name: 'get_trip', args: { tripId: TRIP } },
  { name: 'get_route', args: { tripId: TRIP } },
  { name: 'get_timeline', args: { tripId: TRIP } },
  { name: 'get_stays', args: { tripId: TRIP } },
  { name: 'get_event', args: { eventId: note.eventId } },
  { name: 'where_at', args: { iso_time: note.createdAt } },
]

/** query_graph answers the owner token only. */
const QUERY: Tool = { name: 'query_graph', args: { cypher: 'MATCH (t:Trip) RETURN t.name AS name' } }

const silent: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }

/** A client of a server built for one role from the given trip source and graph. */
async function connect(
  role: WosRole | undefined,
  hiddenTrips: HiddenTripSource,
  graph: Graph,
  log: Logger = silent,
) {
  const server = createWosMcpServer({
    graph,
    zones: { load: async () => [] },
    deletedEvents: noDeletes,
    hiddenTrips,
    presign: async (key) => `https://stub/${key}`,
    log,
    role,
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: 'fail-closed-test', version: '0.0.0' })
  await client.connect(clientTransport)
  return {
    client,
    close: async () => {
      await client.close()
      await server.close()
    },
  }
}

/** One tool's answer, error flag included. */
async function answer(role: WosRole | undefined, hiddenTrips: HiddenTripSource, graph: Graph, tool: Tool) {
  const { client, close } = await connect(role, hiddenTrips, graph)
  try {
    const result = (await client.callTool({ name: tool.name, arguments: tool.args })) as CallToolResult
    return JSON.stringify({ isError: result.isError ?? false, content: result.content })
  } finally {
    await close()
  }
}

/** The graph://stats counts. */
async function stats(role: WosRole | undefined, hiddenTrips: HiddenTripSource, graph: Graph): Promise<unknown> {
  const { client, close } = await connect(role, hiddenTrips, graph)
  try {
    const { contents } = await client.readResource({ uri: 'graph://stats' })
    return JSON.parse((contents[0] as { text: string }).text)
  } finally {
    await close()
  }
}

/** The warnings the server logs while it answers list_trips and graph://stats. */
async function warnings(role: WosRole | undefined, hiddenTrips: HiddenTripSource): Promise<unknown[][]> {
  const warn = vi.fn()
  const { client, close } = await connect(role, hiddenTrips, tripGraph, { ...silent, warn })
  try {
    await client.callTool({ name: 'list_trips', arguments: {} })
    await client.readResource({ uri: 'graph://stats' })
  } finally {
    await close()
  }
  return warn.mock.calls
}

const NO_LIST_WARNING = 'no visible-trip list; every trip withheld'

const OTHER_ROLES = [
  ['the friend tier', 'friend'],
  ['the public tier', 'public'],
  ['no role', undefined],
] as const

describe.each(OTHER_ROLES)('a server for %s built without the list', (_, role) => {
  it.each(TOOLS)('$name answers as for a graph without the trip', async (tool) => {
    const asked = await answer(role, withoutList, tripGraph, tool)
    expect(asked).toBe(await answer(role, withoutList, emptyGraph, tool))
    expect(asked).not.toContain(trip.name)
    expect(asked).not.toContain(note.text)
  })

  it('graph://stats counts nothing', async () => {
    expect(await stats(role, withoutList, tripGraph)).toEqual({ nodes: [], edges: [] })
  })

  it.each([undefined, null, false, 0, ''])(
    'a visible() that resolves to %j instead of a set withholds the trip too',
    async (value) => {
      // outside the type: a source written in JavaScript, or cast
      const noSet = { ...withoutList, visible: async () => value } as unknown as HiddenTripSource
      for (const tool of TOOLS) {
        expect(await answer(role, noSet, tripGraph, tool), tool.name).toBe(
          await answer(role, noSet, emptyGraph, tool),
        )
      }
      expect(await stats(role, noSet, tripGraph)).toEqual({ nodes: [], edges: [] })
    },
  )

  it('where_at and graph://stats hand the graph an empty list of trips to keep', async () => {
    const reads: Params[] = []
    const graph: Graph = {
      read: async (cypher, params = {}) => {
        if (cypher.includes('$visible')) reads.push(params)
        return []
      },
    }
    const { client, close } = await connect(role, withoutList, graph)
    try {
      await client.callTool({ name: 'where_at', arguments: { iso_time: note.createdAt } })
      await client.readResource({ uri: 'graph://stats' })
    } finally {
      await close()
    }
    // two where_at queries and two count queries
    expect(reads.map((params) => params.visible)).toEqual([[], [], [], []])
  })

  it('logs a warning, with the role, each time it withholds every trip', async () => {
    const warning = [NO_LIST_WARNING, { role: role ?? 'none' }]
    expect(await warnings(role, withoutList)).toEqual([warning, warning])
  })
})

describe.each(OTHER_ROLES)('a server for %s with the trip on its list', (_, role) => {
  it.each(TOOLS)('$name shows the trip', async (tool) => {
    expect(await answer(role, withList, tripGraph, tool)).not.toBe(
      await answer(role, withList, emptyGraph, tool),
    )
  })

  it('graph://stats counts the trip', async () => {
    expect(await stats(role, withList, tripGraph)).toEqual({ nodes: NODES, edges: EDGES })
  })

  it('logs no warning', async () => {
    expect(await warnings(role, withList)).toEqual([])
  })
})

describe('the owner server, which gets no list', () => {
  it.each([...TOOLS, QUERY])('$name shows the trip', async (tool) => {
    expect(await answer('owner', withoutList, tripGraph, tool)).not.toBe(
      await answer('owner', withoutList, emptyGraph, tool),
    )
  })

  it('graph://stats counts the whole graph', async () => {
    expect(await stats('owner', withoutList, tripGraph)).toEqual({ nodes: NODES, edges: EDGES })
  })

  it('logs no warning', async () => {
    expect(await warnings('owner', withoutList)).toEqual([])
  })

  it('list_trips leaves out a hidden trip and lists every other', async () => {
    const HIDDEN = 'test-hidden-1'
    const graph: Graph = {
      read: async (cypher) =>
        cypher.includes('AS eventCount')
          ? [TRIP, HIDDEN].map((tripId) => ({ tripId, name: tripId, status: 'archived', eventCount: 1, km: 0 }))
          : [],
    }
    const { client, close } = await connect('owner', { load: async () => new Set([HIDDEN]) }, graph)
    try {
      const result = (await client.callTool({ name: 'list_trips', arguments: {} })) as CallToolResult
      const { trips } = JSON.parse((result.content[0] as { text: string }).text) as { trips: { tripId: string }[] }
      expect(trips.map((listed) => listed.tripId)).toEqual([TRIP])
    } finally {
      await close()
    }
  })
})
