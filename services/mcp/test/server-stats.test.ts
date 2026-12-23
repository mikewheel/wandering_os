import { describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { PUBLISHED_EVENT_TYPES } from '@wos/shared'
import { createWosMcpServer, type WosMcpDeps, type WosRole } from '../src/server.js'
import { noDeletes } from './ledger.js'

/**
 * graph://stats counts nodes by label and edges by type. For friends and
 * anonymous callers the counts leave out the trips withheld from them, as if
 * those trips did not exist, and of the events outside every trip those the
 * homepage does not show; the owner's counts are the whole graph.
 * tools.int.test.ts runs the queries against Neo4j.
 */

const TOTAL_NODES = [
  { label: 'Day', count: 3 },
  { label: 'Event', count: 10 },
  { label: 'Trip', count: 2 },
  { label: 'Video', count: 1 },
]
const TOTAL_EDGES = [
  { type: 'INCLUDES', count: 10 },
  { type: 'NEXT', count: 8 },
]
/** What the queries that leave out the withheld trip answer: its trip, day, four events and the only video are gone. */
const SHOWN_NODES = [
  { label: 'Day', count: 2 },
  { label: 'Event', count: 6 },
  { label: 'Trip', count: 1 },
]
const SHOWN_EDGES = [
  { type: 'INCLUDES', count: 6 },
  { type: 'NEXT', count: 5 },
]

type Read = { cypher: string; params?: Record<string, unknown> }

/** A graph that answers the stats queries, told apart by a fragment, and records them. */
function statsGraph(): { graph: WosMcpDeps['graph']; reads: Read[] } {
  const reads: Read[] = []
  return {
    reads,
    graph: {
      async read(cypher, params) {
        reads.push({ cypher, params })
        const shown = cypher.includes('$hidden')
        if (cypher.includes('labels(')) return shown ? SHOWN_NODES : TOTAL_NODES
        return shown ? SHOWN_EDGES : TOTAL_EDGES
      },
    },
  }
}

async function readStats(
  role: WosRole | undefined,
  hiddenTrips: WosMcpDeps['hiddenTrips'],
  graph: WosMcpDeps['graph'],
): Promise<unknown> {
  const server = createWosMcpServer({
    graph,
    zones: { load: async () => [] },
    deletedEvents: noDeletes,
    hiddenTrips,
    presign: async (key) => `https://stub/${key}`,
    role,
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: 'stats-test', version: '0.0.0' })
  await client.connect(clientTransport)
  try {
    const { contents } = await client.readResource({ uri: 'graph://stats' })
    return JSON.parse((contents[0] as { text: string }).text)
  } finally {
    await client.close()
    await server.close()
  }
}

/** A held trip, withheld from friends, and the one trip the ledger shows them. */
const friendView: WosMcpDeps['hiddenTrips'] = {
  load: async () => new Set(['test-held-1']),
  visible: async () => new Set(['test-open-1']),
}

describe('graph://stats by tier', () => {
  it('the owner counts the whole graph', async () => {
    const { graph, reads } = statsGraph()
    const ownerView = { load: async () => new Set(['test-hidden-1']) }
    expect(await readStats('owner', ownerView, graph)).toEqual({ nodes: TOTAL_NODES, edges: TOTAL_EDGES })
    expect(reads.filter((read) => read.cypher.includes('$hidden'))).toEqual([])
  })

  it.each(['friend', 'public', undefined] as const)(
    '%s gets the counts of one query each that leaves out the withheld trips',
    async (role) => {
      const { graph, reads } = statsGraph()
      expect(await readStats(role, friendView, graph)).toEqual({ nodes: SHOWN_NODES, edges: SHOWN_EDGES })
      // no read of the whole graph, so no count depends on a second read
      expect(reads.map((read) => read.cypher.includes('$hidden'))).toEqual([true, true])
    },
  )

  it('passes the withheld trips, the visible ones and the types of a stray to the graph', async () => {
    const { graph, reads } = statsGraph()
    await readStats('friend', friendView, graph)
    const withheld = reads.filter((read) => read.cypher.includes('$hidden'))
    expect(withheld).toHaveLength(2)
    for (const read of withheld) {
      expect(read.params).toEqual({
        hidden: ['test-held-1'],
        visible: ['test-open-1'],
        strayTypes: [...PUBLISHED_EVENT_TYPES],
      })
    }
  })

  it.each([
    ['the withheld trips', { ...friendView, load: async () => Promise.reject(new Error('ledger unavailable')) }],
    ['the visible trips', { ...friendView, visible: async () => Promise.reject(new Error('ledger unavailable')) }],
  ])('fails closed: when %s cannot be loaded, no counts leave', async (_, failing) => {
    const { graph } = statsGraph()
    await expect(readStats('friend', failing, graph)).rejects.toThrow()
  })
})
