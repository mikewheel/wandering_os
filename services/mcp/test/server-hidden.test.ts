import { describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { createWosMcpServer, type WosMcpDeps } from '../src/server.js'
import { noDeletes } from './ledger.js'

/**
 * UNPUBLISH plan step 4: MCP answers about a hidden trip exactly as it would
 * about a trip that never existed — same wording, same shapes, no existence
 * leak. The hidden set comes from the ledger overlay, never from a graph
 * property (a node property would not survive `just replay`).
 */

const HIDDEN_TRIP = 'test-hidden-1'
const VISIBLE_TRIP = 'test-visible-1'

interface FakeGraph {
  reads: { cypher: string; params?: Record<string, unknown> }[]
  read(cypher: string, params?: Record<string, unknown>): Promise<Record<string, unknown>[]>
}

/** query_graph's read of smoke-test nodes (server-synthetic.test.ts covers it). */
const isSyntheticRead = (cypher: string): boolean => cypher.includes('(e:Synthetic)')

/**
 * Rows keyed by a recognizable fragment of each tool's Cypher. The graph holds
 * no smoke-test nodes, so their read comes back empty.
 */
function fakeGraph(rowsFor: (cypher: string, params?: Record<string, unknown>) => Record<string, unknown>[]): FakeGraph {
  const reads: FakeGraph['reads'] = []
  return {
    reads,
    async read(cypher, params) {
      reads.push({ cypher, params })
      return isSyntheticRead(cypher) ? [] : rowsFor(cypher, params)
    },
  }
}

async function withClient(
  deps: Pick<WosMcpDeps, 'graph' | 'hiddenTrips' | 'role'>,
  run: (call: (name: string, args?: Record<string, unknown>) => Promise<CallToolResult>) => Promise<void>,
): Promise<void> {
  const server = createWosMcpServer({
    zones: { load: async () => [] },
    deletedEvents: noDeletes,
    presign: async (key) => `https://stub/${key}`,
    ...deps,
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: 'hidden-test', version: '0.0.0' })
  await client.connect(clientTransport)
  try {
    await run(
      async (name, args = {}) => (await client.callTool({ name, arguments: args })) as CallToolResult,
    )
  } finally {
    await client.close()
    await server.close()
  }
}

const textOf = (result: CallToolResult): string => {
  const first = result.content?.[0]
  if (first?.type !== 'text') throw new Error('no text content')
  return first.text
}

/**
 * The takedown overlay withholds HIDDEN_TRIP. Both trips are on the list of
 * trips the caller may see, so the overlay alone withholds the hidden one.
 */
const hiddenTrips = {
  load: async () => new Set([HIDDEN_TRIP]),
  visible: async () => new Set([HIDDEN_TRIP, VISIBLE_TRIP]),
}

describe('list_trips excludes hidden trips', () => {
  it('a hidden trip vanishes from the listing', async () => {
    const graph = fakeGraph(() => [
      { tripId: HIDDEN_TRIP, name: 'gone', startedAt: 'a', endedAt: null, status: 'archived', eventCount: 3, km: 1 },
      { tripId: VISIBLE_TRIP, name: 'kept', startedAt: 'b', endedAt: null, status: 'archived', eventCount: 5, km: 2 },
    ])
    await withClient({ graph, hiddenTrips }, async (call) => {
      const payload = JSON.parse(textOf(await call('list_trips'))) as { trips: { tripId: string }[] }
      expect(payload.trips.map((t) => t.tripId)).toEqual([VISIBLE_TRIP])
    })
  })
})

describe('trip-scoped tools answer as if the trip does not exist', () => {
  it('get_trip: identical wording to a genuinely unknown tripId', async () => {
    const graph = fakeGraph((cypher) =>
      cypher.includes('Trip {tripId:$tripId})\n         RETURN') || cypher.includes('t.summary')
        ? [{ tripId: HIDDEN_TRIP, name: 'gone', startedAt: 'a', endedAt: null, status: 'archived', summary: null, tz: null }]
        : [],
    )
    await withClient({ graph, hiddenTrips }, async (call) => {
      const hidden = await call('get_trip', { tripId: HIDDEN_TRIP })
      expect(hidden.isError).toBe(true)
      const unknownGraph = fakeGraph(() => [])
      await withClient({ graph: unknownGraph, hiddenTrips }, async (call2) => {
        const unknown = await call2('get_trip', { tripId: HIDDEN_TRIP })
        expect(textOf(hidden)).toBe(textOf(unknown)) // byte-identical — no existence leak
      })
    })
  })

  it('get_trip never even reads the graph for a hidden tripId', async () => {
    const graph = fakeGraph(() => [{ tripId: HIDDEN_TRIP }])
    await withClient({ graph, hiddenTrips }, async (call) => {
      await call('get_trip', { tripId: HIDDEN_TRIP })
      expect(graph.reads).toHaveLength(0)
    })
  })

  it('get_route: the same empty LineString an unknown trip returns', async () => {
    const graph = fakeGraph(() => [
      { lat: 40.7, lon: -74.0 },
      { lat: 40.71, lon: -74.01 },
    ])
    await withClient({ graph, hiddenTrips }, async (call) => {
      const payload = JSON.parse(textOf(await call('get_route', { tripId: HIDDEN_TRIP }))) as {
        properties: { totalPoints: number; returnedPoints: number }
        geometry: { coordinates: unknown[] }
      }
      expect(payload.properties.totalPoints).toBe(0)
      expect(payload.geometry.coordinates).toEqual([])
      expect(graph.reads).toHaveLength(0)
    })
  })

  it('get_timeline: empty page, null cursor', async () => {
    const graph = fakeGraph(() => [{ eventId: 'e1', type: 'note', t: 1, seq: 'a' }])
    await withClient({ graph, hiddenTrips }, async (call) => {
      const payload = JSON.parse(textOf(await call('get_timeline', { tripId: HIDDEN_TRIP }))) as {
        events: unknown[]
        nextCursor: unknown
      }
      expect(payload.events).toEqual([])
      expect(payload.nextCursor).toBeNull()
      expect(graph.reads).toHaveLength(0)
    })
  })

  it('get_stays: empty list', async () => {
    const graph = fakeGraph(() => [{ eventId: 's1', lat: 40.7, lon: -74.0 }])
    await withClient({ graph, hiddenTrips }, async (call) => {
      const payload = JSON.parse(textOf(await call('get_stays', { tripId: HIDDEN_TRIP }))) as {
        stays: unknown[]
      }
      expect(payload.stays).toEqual([])
      expect(graph.reads).toHaveLength(0)
    })
  })
})

describe('events of a hidden trip', () => {
  it('get_event: an event owned by a hidden trip reads as unavailable', async () => {
    const graph = fakeGraph(() => [
      {
        event: { eventId: 'e-hidden', type: 'note', text: 'secret' },
        labels: ['Event', 'Note'],
        atLat: null,
        atLon: null,
        tripId: HIDDEN_TRIP,
      },
    ])
    await withClient({ graph, hiddenTrips }, async (call) => {
      const result = await call('get_event', { eventId: 'e-hidden' })
      expect(result.isError).toBe(true)
      expect(textOf(result)).toBe('no event e-hidden is available') // same as unknown
    })
  })

  it('get_event: untripped and visible-trip events still resolve', async () => {
    const graph = fakeGraph(() => [
      {
        event: { eventId: 'e-ok', type: 'note', text: 'fine' },
        labels: ['Event', 'Note'],
        atLat: null,
        atLon: null,
        tripId: VISIBLE_TRIP,
      },
    ])
    await withClient({ graph, hiddenTrips }, async (call) => {
      const result = await call('get_event', { eventId: 'e-ok' })
      expect(result.isError).toBeFalsy()
    })
  })

  it('where_at hands the hidden set to the graph so hidden fixes/events never rank', async () => {
    const graph = fakeGraph(() => [])
    await withClient({ graph, hiddenTrips }, async (call) => {
      await call('where_at', { iso_time: '2026-07-04T18:00:00Z' })
      expect(graph.reads.length).toBeGreaterThan(0)
      for (const read of graph.reads) {
        expect(read.params?.hidden).toEqual([HIDDEN_TRIP])
        expect(read.cypher).toContain('$hidden')
      }
    })
  })
})

// query_graph answers the owner token only, and a hidden trip is withheld from
// the owner too.
describe('query_graph row filter (the §7.3 choke point)', () => {
  /** The harvest query the fingerprint runs when trips are hidden. */
  const isHarvest = (cypher: string): boolean => cypher.includes('properties(t) AS trip')

  const HIDDEN_SUBGRAPH = [
    {
      trip: {
        tripId: HIDDEN_TRIP,
        name: 'Secret honeymoon · Jul 2026',
        startedAt: '2026-07-10T09:00:00.000Z',
        endedAt: null,
        status: 'archived',
      },
      nodes: [
        {
          eventId: 'e-h1',
          type: 'note',
          text: 'hidden trip note',
          createdAt: '2026-07-10T12:00:00.000Z',
          t: 1783080000000,
          lat: 40.7,
          lon: -74,
        },
      ],
      days: [{ key: `${HIDDEN_TRIP}#2026-07-10`, date: '2026-07-10', tz: -240 }],
    },
  ]

  it('rows referencing a hidden tripId drop from generic query results', async () => {
    const graph = fakeGraph((cypher) =>
      isHarvest(cypher)
        ? HIDDEN_SUBGRAPH
        : [
            { tripId: HIDDEN_TRIP, name: 'gone' },
            { tripId: VISIBLE_TRIP, name: 'kept' },
            { aliased: HIDDEN_TRIP }, // column-alias escape attempt
          ],
    )
    await withClient({ graph, hiddenTrips, role: 'owner' }, async (call) => {
      const payload = JSON.parse(
        textOf(await call('query_graph', { cypher: 'MATCH (t:Trip) RETURN t.tripId AS tripId, t.name AS name' })),
      ) as { rows: Record<string, unknown>[] }
      expect(payload.rows).toEqual([{ tripId: VISIBLE_TRIP, name: 'kept' }])
    })
  })

  it('a projection that never returns the tripId still cannot enumerate a hidden trip', async () => {
    // The reviewer repro: `MATCH (t:Trip) RETURN t.name AS name, t.startedAt
    // AS startedAt` — rows carry no tripId for the ref filter to key on.
    const graph = fakeGraph((cypher) =>
      isHarvest(cypher)
        ? HIDDEN_SUBGRAPH
        : [
            { name: 'Secret honeymoon · Jul 2026', startedAt: '2026-07-10T09:00:00.000Z' },
            { name: 'kept trip', startedAt: '2026-06-01T00:00:00.000Z' },
          ],
    )
    await withClient({ graph, hiddenTrips, role: 'owner' }, async (call) => {
      const payload = JSON.parse(
        textOf(
          await call('query_graph', {
            cypher: 'MATCH (t:Trip) RETURN t.name AS name, t.startedAt AS startedAt',
          }),
        ),
      ) as { rowCount: number; rows: Record<string, unknown>[] }
      expect(payload.rows).toEqual([{ name: 'kept trip', startedAt: '2026-06-01T00:00:00.000Z' }])
      // rowCount must not leak that a row was dropped
      expect(payload.rowCount).toBe(1)
    })
  })

  it("a hidden trip's event text and coordinates never leave query_graph", async () => {
    // The second repro: project the hidden trip's content without its id.
    const graph = fakeGraph((cypher) =>
      isHarvest(cypher) ? HIDDEN_SUBGRAPH : [{ text: 'hidden trip note', lat: 40.7, lon: -74 }],
    )
    await withClient({ graph, hiddenTrips, role: 'owner' }, async (call) => {
      const payload = JSON.parse(
        textOf(
          await call('query_graph', {
            cypher: `MATCH (t:Trip {tripId:'${HIDDEN_TRIP}'})-[:INCLUDES]->(e:Event) RETURN e.text, e.lat, e.lon`,
          }),
        ),
      ) as { rowCount: number; rows: unknown[] }
      expect(payload.rows).toEqual([])
      expect(payload.rowCount).toBe(0)
    })
  })

  it('bare aliased coordinates of a hidden fix drop too', async () => {
    const graph = fakeGraph((cypher) =>
      isHarvest(cypher) ? HIDDEN_SUBGRAPH : [{ x: 40.7, y: -74 }, { x: 51.5, y: -0.1 }],
    )
    await withClient({ graph, hiddenTrips, role: 'owner' }, async (call) => {
      const payload = JSON.parse(
        textOf(await call('query_graph', { cypher: 'MATCH (g:Geo) RETURN g.lat AS x, g.lon AS y' })),
      ) as { rows: Record<string, unknown>[] }
      expect(payload.rows).toEqual([{ x: 51.5, y: -0.1 }])
    })
  })

  describe('while the graph changes during the call', () => {
    const query = { cypher: 'MATCH (e:Event) RETURN e.text AS text' }
    const kept = { text: 'a note of a visible trip' }

    /** A graph that answers the owner's query with `rows`, and the harvest with what `subgraph` holds then. */
    const changing = (rows: Record<string, unknown>[], subgraph: { before: unknown[]; after: unknown[] }) => {
      let queried = false
      return fakeGraph((cypher) => {
        if (isHarvest(cypher)) return (queried ? subgraph.after : subgraph.before) as Record<string, unknown>[]
        queried = true
        return rows
      })
    }

    it('drops the rows of a deleted trip that leaves the graph as soon as the query has read it', async () => {
      const graph = changing(
        [{ name: 'Secret honeymoon · Jul 2026' }, { text: 'hidden trip note' }, kept],
        { before: HIDDEN_SUBGRAPH, after: [] },
      )
      await withClient({ graph, hiddenTrips, role: 'owner' }, async (call) => {
        const payload = JSON.parse(textOf(await call('query_graph', query))) as unknown
        expect(payload).toEqual({ rowCount: 1, rows: [kept] })
      })
    })

    it('drops the rows of an event that reached a hidden trip just before the query', async () => {
      const [{ trip, nodes, days }] = HIDDEN_SUBGRAPH as [(typeof HIDDEN_SUBGRAPH)[0]]
      const arrived = { ...nodes[0]!, eventId: 'e-h2', text: 'a moment ago', t: 1783080060000 }
      const graph = changing(
        [{ text: 'hidden trip note' }, { text: 'a moment ago' }, { id: 'e-h2' }, kept],
        { before: HIDDEN_SUBGRAPH, after: [{ trip, nodes: [...nodes, arrived], days }] },
      )
      await withClient({ graph, hiddenTrips, role: 'owner' }, async (call) => {
        const payload = JSON.parse(textOf(await call('query_graph', query))) as unknown
        expect(payload).toEqual({ rowCount: 1, rows: [kept] })
      })
    })

    it.each([1, 2])('fails when read %i of the withheld values fails', async (failing) => {
      let harvests = 0
      const graph = fakeGraph((cypher) => {
        if (!isHarvest(cypher)) return [{ text: 'hidden trip note' }]
        harvests += 1
        if (harvests === failing) throw new Error('graph unavailable')
        return HIDDEN_SUBGRAPH
      })
      await withClient({ graph, hiddenTrips, role: 'owner' }, async (call) => {
        const result = await call('query_graph', query)
        expect(result.isError).toBe(true)
        expect(textOf(result)).toBe('graph unavailable')
        expect(harvests).toBe(failing)
      })
    })
  })

  it('no harvest query runs when nothing is hidden', async () => {
    const graph = fakeGraph(() => [{ name: 'kept' }])
    const nothingHidden = { load: async () => new Set<string>() }
    await withClient({ graph, hiddenTrips: nothingHidden, role: 'owner' }, async (call) => {
      const payload = JSON.parse(
        textOf(await call('query_graph', { cypher: 'MATCH (t:Trip) RETURN t.name AS name' })),
      ) as { rows: unknown[] }
      expect(payload.rows).toEqual([{ name: 'kept' }])
      expect(graph.reads.filter((r) => !isSyntheticRead(r.cypher))).toHaveLength(1) // the user query only
    })
  })

  it('fails closed: a harvest error fails the tool call instead of leaking', async () => {
    const graph = fakeGraph((cypher) => {
      if (isHarvest(cypher)) throw new Error('graph unavailable')
      return [{ name: 'Secret honeymoon · Jul 2026' }]
    })
    await withClient({ graph, hiddenTrips, role: 'owner' }, async (call) => {
      const result = await call('query_graph', { cypher: 'MATCH (t:Trip) RETURN t.name AS name' })
      expect(result.isError).toBe(true)
      expect(textOf(result)).not.toContain('Secret honeymoon')
    })
  })
})
