import { describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createWosMcpServer, type WosMcpDeps, type WosRole } from '../src/server.js'

/**
 * graph://stats counts nodes by label and edges by type. For friends and
 * anonymous callers the counts leave out the trips withheld from them, as if
 * those trips did not exist; the owner's counts are the whole graph.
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
/** The withheld trip's share: one trip, its day, four events, the only video. */
const WITHHELD_NODES = [
  { label: 'Day', count: 1 },
  { label: 'Event', count: 4 },
  { label: 'Trip', count: 1 },
  { label: 'Video', count: 1 },
]
const WITHHELD_EDGES = [
  { type: 'INCLUDES', count: 4 },
  { type: 'NEXT', count: 3 },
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
        const withheld = cypher.includes('$hidden')
        if (cypher.includes('labels(')) return withheld ? WITHHELD_NODES : TOTAL_NODES
        return withheld ? WITHHELD_EDGES : TOTAL_EDGES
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
    '%s gets counts without the withheld trips and loses a label they held every node of',
    async (role) => {
      const { graph } = statsGraph()
      expect(await readStats(role, friendView, graph)).toEqual({
        nodes: [
          { label: 'Day', count: 2 },
          { label: 'Event', count: 6 },
          { label: 'Trip', count: 1 },
        ],
        edges: [
          { type: 'INCLUDES', count: 6 },
          { type: 'NEXT', count: 5 },
        ],
      })
    },
  )

  it('passes the withheld trips and the visible ones to the graph', async () => {
    const { graph, reads } = statsGraph()
    await readStats('friend', friendView, graph)
    const withheld = reads.filter((read) => read.cypher.includes('$hidden'))
    expect(withheld).toHaveLength(2)
    for (const read of withheld) {
      expect(read.params).toEqual({ hidden: ['test-held-1'], visible: ['test-open-1'] })
    }
  })

  it('fails closed: when the withheld trips cannot be loaded, no counts leave', async () => {
    const { graph } = statsGraph()
    const failing = { load: async () => Promise.reject(new Error('ledger unavailable')) }
    await expect(readStats('friend', failing, graph)).rejects.toThrow()
  })
})
