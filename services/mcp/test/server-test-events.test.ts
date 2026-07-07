import { describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { createWosMcpServer, type WosMcpDeps } from '../src/server.js'

/**
 * Test-event overlay (PRD §7.3, §15): CI/deploy smoke and integration-test
 * events (graph-writer stamps `test: true`) never surface on a friend-facing
 * BROWSING/LISTING/QUERY surface — but a DIRECT `get_event` by id MUST still
 * return them, because the post-deploy smoke POSTs a `meta.smoke: true` event,
 * waits for it to graph, then asserts MCP `get_event` returns it. This file is
 * the regression proof of exactly that split.
 */

interface FakeGraph {
  reads: { cypher: string; params?: Record<string, unknown> }[]
  read(cypher: string, params?: Record<string, unknown>): Promise<Record<string, unknown>[]>
}

function fakeGraph(
  rowsFor: (cypher: string, params?: Record<string, unknown>) => Record<string, unknown>[],
): FakeGraph {
  const reads: FakeGraph['reads'] = []
  return {
    reads,
    async read(cypher, params) {
      reads.push({ cypher, params })
      return rowsFor(cypher, params)
    },
  }
}

async function withClient(
  deps: Pick<WosMcpDeps, 'graph'> & Partial<Pick<WosMcpDeps, 'hiddenTrips'>>,
  run: (call: (name: string, args?: Record<string, unknown>) => Promise<CallToolResult>) => Promise<void>,
): Promise<void> {
  const server = createWosMcpServer({
    zones: { load: async () => [] },
    hiddenTrips: { load: async () => new Set<string>() },
    presign: async (key) => `https://stub/${key}`,
    ...deps,
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: 'test-events', version: '0.0.0' })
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

const SMOKE_ID = '0197d2a6-0000-4000-8000-000000000070'

describe('get_event still returns a smoke event (the CI smoke assertion)', () => {
  // The exact node the post-deploy smoke produces: an untripped `note` with
  // meta.smoke=true, graphed with `test: true` by the writer.
  const smokeRow = [
    {
      event: {
        eventId: SMOKE_ID,
        type: 'note',
        text: 'wos smoke test — safe to delete',
        test: true,
      },
      labels: ['Event', 'Note'],
      atLat: null,
      atLon: null,
      tripId: null,
    },
  ]

  it('get_event by id returns the smoke node — NOT filtered as a test event', async () => {
    const graph = fakeGraph(() => smokeRow)
    await withClient({ graph }, async (call) => {
      const result = await call('get_event', { eventId: SMOKE_ID })
      expect(result.isError).toBeFalsy()
      const text = textOf(result)
      // the smoke asserts the response body contains the eventId (smoke.ts)
      expect(text).toContain(SMOKE_ID)
      const payload = JSON.parse(text) as { event: { test?: boolean; text: string } }
      expect(payload.event.text).toBe('wos smoke test — safe to delete')
    })
  })
})

describe('query_graph drops test-flagged rows (browsing surface)', () => {
  it('a smoke event projected via RETURN e / properties(e) is withheld', async () => {
    const graph = fakeGraph(() => [
      { event: { eventId: SMOKE_ID, type: 'note', text: 'wos smoke test — safe to delete', test: true } },
      { event: { eventId: 'real-1', type: 'note', text: 'a real note' } },
    ])
    await withClient({ graph }, async (call) => {
      const payload = JSON.parse(
        textOf(await call('query_graph', { cypher: 'MATCH (e:Event) RETURN properties(e) AS event' })),
      ) as { rowCount: number; rows: { event: { eventId: string } }[] }
      expect(payload.rows.map((r) => r.event.eventId)).toEqual(['real-1'])
      // rowCount reflects what leaves — no gap that would hint a row was dropped
      expect(payload.rowCount).toBe(1)
    })
  })

  it('a bare test:true column drops the row', async () => {
    const graph = fakeGraph(() => [
      { eventId: SMOKE_ID, test: true },
      { eventId: 'real-1', test: false },
      { eventId: 'real-2' },
    ])
    await withClient({ graph }, async (call) => {
      const payload = JSON.parse(
        textOf(await call('query_graph', { cypher: 'MATCH (e:Event) RETURN e.eventId AS eventId, e.test AS test' })),
      ) as { rows: { eventId: string }[] }
      expect(payload.rows.map((r) => r.eventId)).toEqual(['real-1', 'real-2'])
    })
  })
})

describe('where_at excludes test nodes at the Cypher level (untripped smoke leak vector)', () => {
  it('both fix and event queries carry NOT coalesce(<node>.test, false)', async () => {
    const graph = fakeGraph(() => [])
    await withClient({ graph }, async (call) => {
      await call('where_at', { iso_time: '2026-07-04T18:00:00Z' })
      const nodeReads = graph.reads.filter((r) => /MATCH \((g|e):(Geo|Event)\)/.test(r.cypher))
      expect(nodeReads.length).toBeGreaterThanOrEqual(2)
      for (const read of nodeReads) {
        expect(read.cypher).toMatch(/NOT coalesce\((g|e)\.test, false\)/)
      }
    })
  })
})

describe('trip-scoped browsing tools exclude in-trip test events at the Cypher level', () => {
  it('get_timeline filters test events in its query', async () => {
    const graph = fakeGraph(() => [])
    await withClient({ graph }, async (call) => {
      await call('get_timeline', { tripId: 'test-trip-1' })
      expect(graph.reads[0]!.cypher).toContain('NOT coalesce(e.test, false)')
    })
  })

  it('list_trips counts exclude test events', async () => {
    const graph = fakeGraph(() => [])
    await withClient({ graph }, async (call) => {
      await call('list_trips')
      expect(graph.reads[0]!.cypher).toContain('NOT coalesce(e.test, false)')
    })
  })
})
