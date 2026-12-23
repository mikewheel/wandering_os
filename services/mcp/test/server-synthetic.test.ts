import { describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { hiddenTripsFor } from '../src/hiddenTrips.js'
import { createWosMcpServer, type WosMcpDeps, type WosRole } from '../src/server.js'
import { ledgerOf, noDeletes } from './ledger.js'

/**
 * Synthetic (smoke) events carry the `:Synthetic` label (graph-writer
 * labels.ts). Every friend-facing tool that can surface an untripped event
 * must exclude those nodes in the query itself — `AND NOT e:Synthetic`, in the
 * openCypher common subset — so a leaked post-deploy smoke can never appear on
 * a friend-facing surface (MCP is one). This is a pure query-shape assertion:
 * the real exclusion is proven end-to-end against Neo4j in tools.int.test.ts.
 */

const TRIP = 'test-trip'

interface FakeGraph {
  reads: { cypher: string; params?: Record<string, unknown> }[]
  read(cypher: string, params?: Record<string, unknown>): Promise<Record<string, unknown>[]>
}

function fakeGraph(
  rowsFor: (cypher: string) => Record<string, unknown>[] = () => [],
): FakeGraph {
  const reads: FakeGraph['reads'] = []
  return {
    reads,
    async read(cypher, params) {
      reads.push({ cypher, params })
      return rowsFor(cypher)
    },
  }
}

async function withClient(
  graph: FakeGraph,
  run: (call: (name: string, args?: Record<string, unknown>) => Promise<CallToolResult>) => Promise<void>,
  role?: WosRole,
): Promise<void> {
  const deps: WosMcpDeps = {
    graph,
    zones: { load: async () => [] },
    // the ledger shows the trip these tests ask about
    hiddenTrips: hiddenTripsFor(role, ledgerOf([[TRIP, null]])),
    deletedEvents: noDeletes,
    presign: async (key) => `https://stub/${key}`,
    role,
  }
  const server = createWosMcpServer(deps)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: 'synthetic-test', version: '0.0.0' })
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

/** Every read whose Cypher matches the fragment carries the exclusion. */
const everyMatching = (graph: FakeGraph, fragment: string): void => {
  const matches = graph.reads.filter((r) => r.cypher.includes(fragment))
  expect(matches.length).toBeGreaterThan(0)
  for (const read of matches) expect(read.cypher).toContain('NOT e:Synthetic')
}

describe('friend-facing tools exclude synthetic (smoke) nodes', () => {
  it('get_timeline filters e:Synthetic', async () => {
    const graph = fakeGraph()
    await withClient(graph, async (call) => {
      await call('get_timeline', { tripId: TRIP })
    })
    everyMatching(graph, '(e:Event)')
  })

  it('where_at filters synthetic events (the untripped, all-trip ranking tool)', async () => {
    const graph = fakeGraph()
    await withClient(graph, async (call) => {
      await call('where_at', { iso_time: '2026-06-03T18:00:00Z' })
    })
    // where_at's event ranking is the untripped-visible path a smoke would ride.
    everyMatching(graph, 'abs(e.t - $t)')
  })
})

const textOf = (result: CallToolResult): string => {
  const first = result.content?.[0]
  if (first?.type !== 'text') throw new Error('no text content')
  return first.text
}

describe('query_graph withholds synthetic events however the caller projects them', () => {
  const SMOKE_ID = '0197d2a6-0000-4000-8000-000000000070'
  const SMOKE_TEXT = 'wos smoke test — safe to delete'
  const isHarvest = (cypher: string): boolean => cypher.includes('(e:Synthetic)')
  // The harvest returns the smoke node's properties; the caller's own query
  // returns one smoke row and one real row, with no label column to filter on.
  const graphWith = (smokeRow: Record<string, unknown>, realRow: Record<string, unknown>) =>
    fakeGraph((cypher) =>
      isHarvest(cypher)
        ? [{ event: { eventId: SMOKE_ID, type: 'note', text: SMOKE_TEXT, t: 1783080000000 } }]
        : [smokeRow, realRow],
    )
  // query_graph answers the owner token only
  const query = async (graph: FakeGraph, cypher: string) => {
    let payload: { rowCount: number; rows: Record<string, unknown>[] } | undefined
    await withClient(
      graph,
      async (call) => {
        payload = JSON.parse(textOf(await call('query_graph', { cypher })))
      },
      'owner',
    )
    return payload!
  }

  it('RETURN e.text: the smoke text is withheld and rowCount counts what leaves', async () => {
    const graph = graphWith({ text: SMOKE_TEXT }, { text: 'a real note' })
    const payload = await query(graph, 'MATCH (e:Event) RETURN e.text AS text')
    expect(payload.rows).toEqual([{ text: 'a real note' }])
    expect(payload.rowCount).toBe(1)
  })

  it('RETURN e.eventId under an alias: the smoke id is withheld', async () => {
    const graph = graphWith({ id: SMOKE_ID }, { id: 'real-1' })
    const payload = await query(graph, 'MATCH (e:Event) RETURN e.eventId AS id')
    expect(payload.rows).toEqual([{ id: 'real-1' }])
  })

  it('RETURN e.t: a synthetic timestamp is withheld', async () => {
    const graph = graphWith({ t: 1783080000000 }, { t: 1783080000001 })
    const payload = await query(graph, 'MATCH (e:Event) RETURN e.t AS t')
    expect(payload.rows).toEqual([{ t: 1783080000001 }])
  })

  it('with no synthetic nodes in the graph, every row leaves', async () => {
    const graph = fakeGraph((cypher) => (isHarvest(cypher) ? [] : [{ text: 'a' }, { text: 'b' }]))
    const payload = await query(graph, 'MATCH (e:Event) RETURN e.text AS text')
    expect(payload.rows).toEqual([{ text: 'a' }, { text: 'b' }])
  })
})
