import { describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { createWosMcpServer, type WosMcpDeps } from '../src/server.js'

/**
 * Synthetic (smoke) events carry the `:Synthetic` label (graph-writer
 * labels.ts). Every friend-facing tool that can surface an untripped event
 * must exclude those nodes in the query itself — `AND NOT e:Synthetic`, in the
 * openCypher common subset — so a leaked post-deploy smoke can never appear on
 * a friend-facing surface (MCP is one). This is a pure query-shape assertion:
 * the real exclusion is proven end-to-end against Neo4j in tools.int.test.ts.
 */

interface FakeGraph {
  reads: { cypher: string; params?: Record<string, unknown> }[]
  read(cypher: string, params?: Record<string, unknown>): Promise<Record<string, unknown>[]>
}

function fakeGraph(): FakeGraph {
  const reads: FakeGraph['reads'] = []
  return {
    reads,
    async read(cypher, params) {
      reads.push({ cypher, params })
      return []
    },
  }
}

async function withClient(
  graph: FakeGraph,
  run: (call: (name: string, args?: Record<string, unknown>) => Promise<CallToolResult>) => Promise<void>,
): Promise<void> {
  const deps: WosMcpDeps = {
    graph,
    zones: { load: async () => [] },
    hiddenTrips: { load: async () => new Set<string>() },
    presign: async (key) => `https://stub/${key}`,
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
      await call('get_timeline', { tripId: 'test-trip' })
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
