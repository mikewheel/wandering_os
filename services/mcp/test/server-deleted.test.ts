import { describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { TripVisibilityState } from '@wos/shared'
import { createWosMcpServer, type WosRole } from '../src/server.js'
import { hiddenTripsFor, mcpWithheldReason } from '../src/hiddenTrips.js'
import type { LedgerScanSource } from '../src/ledgerScan.js'
import { ledgerOf, noDeletes } from './ledger.js'

/**
 * A trip removed by trip_delete is withheld as `deleted` through its ledger
 * tombstone (ledgerScan.int.test.ts runs the scan). Every tool a tier can
 * call then answers about it as about a trip that never existed: while the
 * graph still holds the trip, before the graph-writer has handled the delete,
 * and after the graph-writer has removed it. The owner's `query_graph` probes
 * here return stored values; a value a query computes can still read the
 * trip until the graph-writer removes it (PRD §7.3).
 */

type Row = Record<string, unknown>

const DELETED = 'test-deleted-1'
const TRIP = {
  tripId: DELETED,
  name: 'Gone · Aug 2026',
  startedAt: '2026-08-10T15:00:00.000Z',
  endedAt: null,
  status: 'archived',
}
const NOTE = {
  eventId: 'e-deleted-1',
  type: 'note',
  createdAt: '2026-08-10T15:10:00.000Z',
  text: 'a note of the deleted trip',
  lat: 44.3876,
  lon: -68.2039,
  t: Date.parse('2026-08-10T15:10:00.000Z'),
  seq: 'a',
}

/** The graph before the graph-writer handled the delete, answering each tool's query. */
function stillHeld(cypher: string, params?: Row): Row[] {
  const hidden = (params?.hidden as string[] | undefined) ?? []
  // query_graph's read of smoke-test nodes: there are none
  if (cypher.includes('(e:Synthetic)')) return []
  // query_graph's harvest of the hidden trips' values
  if (cypher.includes('properties(t) AS trip')) {
    return hidden.includes(DELETED) ? [{ trip: TRIP, nodes: [NOTE], dates: ['2026-08-10'] }] : []
  }
  // where_at leaves the hidden trips out in its query, and keeps a caller
  // limited to the trips the ledger shows to those
  if (cypher.includes('$hidden')) {
    const visible = params?.visible as string[] | null | undefined
    const shown = !hidden.includes(DELETED) && (visible == null || visible.includes(DELETED))
    return shown ? [{ ...NOTE, dtSec: 0 }] : []
  }
  if (cypher.includes('MATCH (e:Event {eventId:$eventId})')) {
    return [{ event: NOTE, labels: ['Event', 'Note', 'Geo'], atLat: null, atLon: null, tripId: DELETED }]
  }
  if (cypher.includes('eventCount')) return [{ ...TRIP, eventCount: 1, km: 0.4 }]
  if (cypher.includes('t.summary AS summary')) return [{ ...TRIP, summary: 'gone', tz: -240 }]
  if (cypher.includes('RETURN g.lat AS lat, g.lon AS lon')) return [{ lat: NOTE.lat, lon: NOTE.lon }]
  if (cypher.includes('(s:Stay)')) {
    return [{ eventId: 's-deleted-1', lat: NOTE.lat, lon: NOTE.lon, startedAt: NOTE.createdAt, durationMin: 30, text: null, nearbyEvents: 1 }]
  }
  if (cypher.includes('$afterT')) return [NOTE]
  // query_graph's own queries
  if (cypher.includes('t.tripId AS tripId')) return [{ tripId: DELETED, name: TRIP.name }]
  if (cypher.includes('t.name AS name')) return [{ name: TRIP.name }]
  if (cypher.includes('e.text AS text')) return [{ text: NOTE.text, lat: NOTE.lat, lon: NOTE.lon }]
  return []
}

type Call = [string, Row]

/** The tools every tier has. */
const TOOLS: Call[] = [
  ['list_trips', {}],
  ['get_trip', { tripId: DELETED }],
  ['get_route', { tripId: DELETED }],
  ['get_timeline', { tripId: DELETED }],
  ['get_stays', { tripId: DELETED }],
  ['get_event', { eventId: NOTE.eventId }],
  ['where_at', { iso_time: NOTE.createdAt }],
]

/** query_graph answers the owner token only. */
const QUERIES: Call[] = [
  ['query_graph', { cypher: 'MATCH (t:Trip) RETURN t.tripId AS tripId, t.name AS name' }],
  ['query_graph', { cypher: 'MATCH (t:Trip) RETURN t.name AS name' }],
  ['query_graph', { cypher: 'MATCH (e:Event) RETURN e.text AS text, e.lat AS lat, e.lon AS lon' }],
]

/** What one tier can call. */
const callsOf = (role: WosRole): Call[] => (role === 'owner' ? [...TOOLS, ...QUERIES] : TOOLS)

/**
 * The tombstone as the produce function and the graph-writer write it, on a
 * row that also holds the trip. A hold alone leaves the trip to the owner.
 */
const TOMBSTONE: TripVisibilityState = {
  deletedAt: '2026-08-13T15:00:00.000Z',
  visibility: 'hidden',
  publishWhileLive: false,
  startedAt: TRIP.startedAt,
}

/**
 * The ledger as the MCP handler reads it: the trip's STATE row, classified by
 * the server's rule, or no row at all.
 */
const ledgerWith = (state: TripVisibilityState | undefined): LedgerScanSource =>
  ledgerOf(state ? [[DELETED, mcpWithheldReason(state)]] : [])

/** Every call's answer, from a server on the given tier, graph and STATE row. */
async function answers(
  role: WosRole,
  rows: (cypher: string, params?: Row) => Row[],
  state: TripVisibilityState | undefined,
): Promise<{ tool: string; isError: boolean; text: string }[]> {
  const server = createWosMcpServer({
    graph: { read: async (cypher, params) => rows(cypher, params) },
    zones: { load: async () => [] },
    deletedEvents: noDeletes,
    hiddenTrips: hiddenTripsFor(role, ledgerWith(state)),
    presign: async (key) => `https://stub/${key}`,
    role,
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: 'deleted-test', version: '0.0.0' })
  await client.connect(clientTransport)
  try {
    const out = []
    for (const [tool, args] of callsOf(role)) {
      const result = (await client.callTool({ name: tool, arguments: args })) as CallToolResult
      const first = result.content?.[0]
      out.push({ tool, isError: result.isError === true, text: first?.type === 'text' ? first.text : '' })
    }
    return out
  } finally {
    await client.close()
    await server.close()
  }
}

describe.each(['owner', 'friend', 'public'] as const)('a deleted trip, %s tier', (role) => {
  it.each([
    ['while the graph still holds it', stillHeld],
    ['after the graph-writer removed it', () => []],
  ])('%s: every tool answers as for a trip that never existed', async (_, rows) => {
    const deleted = await answers(role, rows, TOMBSTONE)
    const never = await answers(role, () => [], undefined)
    expect(deleted).toEqual(never)
    expect(JSON.stringify(deleted)).not.toContain(NOTE.text)
    expect(JSON.stringify(deleted)).not.toContain(TRIP.name)
  })

  it('the graph still holding it would show it without its tombstone', async () => {
    const visible = await answers(role, stillHeld, { startedAt: TRIP.startedAt })
    expect(JSON.stringify(visible)).toContain(TRIP.name)
    expect(JSON.stringify(visible)).toContain(NOTE.text)
  })
})
