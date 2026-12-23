import { describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { PrivacyZone } from '@wos/shared'
import { hiddenTripsFor } from '../src/hiddenTrips.js'
import { createWosMcpServer, type WosRole } from '../src/server.js'
import { ledgerOf, noDeletes } from './ledger.js'

/**
 * A night inside a privacy zone is recorded at the last fix outside it. The two
 * tools whose rows do not say that they are stays must hide that place too.
 */
const ZONE: PrivacyZone = {
  id: 'z', name: 'hotel', kind: 'lodging', center: { lat: 40.7, lon: -74 }, radiusM: 400,
}
const AT_DOOR = { lat: 40.7 + 430 / 111_195, lon: -74 }
const TRIP = 'T'

async function call(
  rows: Record<string, unknown>[],
  name: string,
  args: Record<string, unknown>,
  role?: WosRole,
) {
  const server = createWosMcpServer({
    graph: { read: async () => rows },
    zones: { load: async () => [ZONE] },
    deletedEvents: noDeletes,
    // the ledger shows the trip these tests ask about
    hiddenTrips: hiddenTripsFor(role, ledgerOf([[TRIP, null]])),
    presign: async (key) => `https://stub/${key}`,
    role,
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: 'edge-stay-test', version: '0.0.0' })
  await client.connect(clientTransport)
  try {
    const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[] }
    return JSON.parse(result.content[0]!.text) as Record<string, unknown>
  } finally {
    await client.close()
  }
}

describe('stays at the edge of a zone', () => {
  it('get_stays keeps the dwell without its coordinates', async () => {
    const out = await call([{ eventId: 's', ...AT_DOOR, durationMin: 600 }], 'get_stays', { tripId: TRIP })
    expect(out.stays).toEqual([{ eventId: 's', lat: null, lon: null, durationMin: 600 }])
  })

  it('query_graph drops renamed columns for the owner', async () => {
    const out = await call(
      [{ a: AT_DOOR.lat, b: AT_DOOR.lon }],
      'query_graph',
      { cypher: 'MATCH (s:Stay) RETURN s.lat AS a, s.lon AS b' },
      'owner',
    )
    expect(out).toEqual({ rowCount: 0, rows: [] })
  })
})
