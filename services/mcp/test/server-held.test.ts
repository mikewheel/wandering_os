import { describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { TripVisibilityState } from '@wos/shared'
import { createWosMcpServer, type WosMcpDeps, type WosRole } from '../src/server.js'
import { hiddenTripsFor, mcpWithheldReason } from '../src/hiddenTrips.js'
import type { LedgerScanSource } from '../src/ledgerScan.js'
import { ledgerOf, noDeletes } from './ledger.js'

/**
 * A trip that started with "Publish while live" off is held until it ends
 * (PRD §9.3). Friends and anonymous callers get the answer a trip that does
 * not exist gets, from every tool; the owner token sees the trip. The same
 * holds before the trip's trip_start is stored, because that event can hold
 * the trip, and while the ledger scan has no STATE row for the trip at all.
 * The hold comes from the ledger STATE row through the server's rule, as in
 * production.
 */

const HELD = 'test-held-1'

const heldTrip = {
  tripId: HELD,
  name: 'Held trip · Jul 2026',
  startedAt: '2026-07-10T09:00:00.000Z',
  endedAt: null,
  status: 'live',
  summary: null,
  tz: -420,
}
const heldNote = {
  eventId: 'e-held',
  type: 'note',
  createdAt: '2026-07-10T12:00:00.000Z',
  text: 'held note',
  lat: 40.7,
  lon: -74,
  t: 1783080000000,
  seq: '01J0000000000000000000000A',
}
const heldDay = { key: `${HELD}#2026-07-10`, date: '2026-07-10', tz: -420 }

type Graph = WosMcpDeps['graph']

/** A graph holding one held trip. Each tool's Cypher is recognized by a fragment. */
const heldGraph: Graph = {
  async read(cypher, params = {}) {
    const hidden = (params.hidden as string[] | undefined) ?? []
    if (cypher.includes('(e:Synthetic)')) return [] // no smoke-test nodes
    if (cypher.includes('properties(t) AS trip')) {
      // query_graph's harvest of the withheld subgraph
      return hidden.includes(HELD) ? [{ trip: heldTrip, nodes: [heldNote], days: [heldDay] }] : []
    }
    if (cypher.includes('$hidden')) {
      // where_at excludes withheld trips in the query itself, and keeps a
      // caller limited to the trips the ledger shows to those
      const visible = params.visible as string[] | null | undefined
      const shown = !hidden.includes(HELD) && (visible == null || visible.includes(HELD))
      return shown ? [{ ...heldNote, dtSec: 0 }] : []
    }
    if (cypher.includes('AS eventCount')) return [{ ...heldTrip, eventCount: 1, km: 1.2 }]
    if (cypher.includes('t.summary AS summary')) return params.tripId === HELD ? [heldTrip] : []
    if (cypher.includes('UNWIND labels(e)')) return [{ label: 'Note', count: 1 }]
    if (cypher.includes('d.date AS date, events')) return [{ date: '2026-07-10', events: 1 }]
    if (cypher.includes('sum(tr.meters) / 1000.0 AS km')) return [{ km: 1.2 }]
    if (cypher.includes('WITH g ORDER BY g.t, g.seq')) {
      return [
        { lat: 40.7, lon: -74 },
        { lat: 40.71, lon: -74.01 },
      ]
    }
    if (cypher.includes('$afterT')) return [heldNote]
    if (cypher.includes('(s:Stay)')) {
      return [{ eventId: 's-held', lat: 40.7, lon: -74, startedAt: heldNote.createdAt, durationMin: 30, text: null, nearbyEvents: 1 }]
    }
    if (cypher.includes('properties(e) AS event')) {
      return [{ event: heldNote, labels: ['Event', 'Note'], atLat: null, atLon: null, tripId: HELD }]
    }
    // query_graph's own queries
    if (cypher.includes('RETURN d.key AS key, d.tz AS tz')) return [{ key: heldDay.key, tz: heldDay.tz }]
    if (cypher.includes('RETURN t.status AS status, t.tz AS tz')) {
      return [{ status: heldTrip.status, tz: heldTrip.tz }]
    }
    return [{ name: heldTrip.name, startedAt: heldTrip.startedAt }]
  },
}

/** The same graph without the trip: the answers a trip that does not exist gets. */
const emptyGraph: Graph = { read: async () => [] }

type Tool = { name: string; args: Record<string, unknown> }

/** The tools every tier has. */
const TOOLS: Tool[] = [
  { name: 'list_trips', args: {} },
  { name: 'get_trip', args: { tripId: HELD } },
  { name: 'get_route', args: { tripId: HELD } },
  { name: 'get_timeline', args: { tripId: HELD } },
  { name: 'get_stays', args: { tripId: HELD } },
  { name: 'get_event', args: { eventId: heldNote.eventId } },
  { name: 'where_at', args: { iso_time: heldNote.createdAt } },
]

/** query_graph answers the owner token only. */
const QUERIES: Tool[] = [
  { name: 'query_graph', args: { cypher: 'MATCH (t:Trip) RETURN t.name AS name, t.startedAt AS startedAt' } },
  { name: 'query_graph', args: { cypher: 'MATCH (d:Day) RETURN d.key AS key, d.tz AS tz' } },
  { name: 'query_graph', args: { cypher: 'MATCH (t:Trip) RETURN t.status AS status, t.tz AS tz' } },
]

/** What one tier can call. */
const toolsOf = (role: WosRole): Tool[] => (role === 'owner' ? [...TOOLS, ...QUERIES] : TOOLS)

/** A STATE row: the fields the rule reads, and pointers and counts that it ignores. */
type StateRow = TripVisibilityState & Record<string, unknown>

/**
 * The ledger as the MCP handler reads it: the trip's STATE row, classified by
 * the server's rule, or no row for the trip at all.
 */
const ledgerWith = (state: StateRow | undefined): LedgerScanSource =>
  ledgerOf(state ? [[HELD, mcpWithheldReason(state)]] : [])

async function answer(role: WosRole, state: StateRow | undefined, graph: Graph, tool: Tool): Promise<string> {
  const server = createWosMcpServer({
    graph,
    zones: { load: async () => [] },
    deletedEvents: noDeletes,
    hiddenTrips: hiddenTripsFor(role, ledgerWith(state)),
    presign: async (key) => `https://stub/${key}`,
    role,
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: 'held-test', version: '0.0.0' })
  await client.connect(clientTransport)
  try {
    const result = (await client.callTool({ name: tool.name, arguments: tool.args })) as CallToolResult
    return JSON.stringify({ isError: result.isError ?? false, content: result.content })
  } finally {
    await client.close()
    await server.close()
  }
}

const started = { startedAt: heldTrip.startedAt }
const held: StateRow = { ...started, publishWhileLive: false }
const ended: StateRow = { ...held, endedAt: '2026-07-12T18:00:00.000Z' }
const released: StateRow = { ...held, holdReleasedAt: '2026-07-11T08:00:00.000Z' }
/**
 * Events that reached the graph before their trip_start: the graph-writer's
 * row has pointers and counts and no startedAt, and the trip_start that
 * arrives later can hold the trip.
 */
const early: StateRow = { lastEventId: heldNote.eventId, lastEventT: heldNote.t, count_Note: 1 }

/** A trip the ledger scan has no STATE row for, such as one that started after the cached scan. */
const unknown = undefined

describe.each([
  ['friend', 'a held trip', held],
  ['public', 'a held trip', held],
  ['friend', 'a trip whose trip_start is not stored yet', early],
  ['public', 'a trip whose trip_start is not stored yet', early],
  ['friend', 'a trip with no STATE row in the scan', unknown],
  ['public', 'a trip with no STATE row in the scan', unknown],
] as const)('asked by the %s tier, %s', (role, _, state) => {
  it.each(TOOLS)('$name answers as for a trip that does not exist', async (tool) => {
    const asked = await answer(role, state, heldGraph, tool)
    expect(asked).toBe(await answer(role, state, emptyGraph, tool))
    expect(asked).not.toContain('Held trip')
    expect(asked).not.toContain('held note')
  })
})

describe.each([
  ['a held trip', held],
  ['a trip whose trip_start is not stored yet', early],
  ['a trip with no STATE row in the scan', unknown],
] as const)('asked by the owner token, %s', (_, state) => {
  it.each(toolsOf('owner'))('$name shows the trip', async (tool) => {
    expect(await answer('owner', state, heldGraph, tool)).not.toBe(
      await answer('owner', state, emptyGraph, tool),
    )
  })
})

describe('a held trip that is also hidden', () => {
  it('stays hidden from the owner too', async () => {
    const both = { ...held, visibility: 'hidden' }
    const tool = TOOLS[1]!
    expect(await answer('owner', both, heldGraph, tool)).toBe(
      await answer('owner', both, emptyGraph, tool),
    )
  })
})

describe.each([
  ['trip_end', ended],
  ['the owner’s release', released],
] as const)('after %s, every tier sees the trip', (_, state) => {
  it.each(
    (['owner', 'friend', 'public'] as const).flatMap((role) => toolsOf(role).map((tool) => ({ role, ...tool }))),
  )('$role: $name shows the trip', async ({ role, ...tool }) => {
    expect(await answer(role, state, heldGraph, tool)).not.toBe(
      await answer(role, state, emptyGraph, tool),
    )
  })
})
