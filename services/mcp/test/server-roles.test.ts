import { describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { hiddenTripsFor } from '../src/hiddenTrips.js'
import { createWosMcpServer, type WosRole } from '../src/server.js'
import { ledgerOf, noDeletes } from './ledger.js'

/**
 * §7.1 by tier. `query_graph` answers the owner only: its scrub compares
 * stored values, so a value the caller's own query computes passes it.
 * Only the owner may presign non-image attachments — raw video/audio ride
 * the pipeline un-re-encoded, so their embedded device + GPS metadata was
 * never stripped. friend and the anonymous public tier get image links only.
 */

/** A ledger with no trips: the events these tests read belong to none. */
const noTrips = ledgerOf([])

const SEVEN_TOOLS = [
  'get_event',
  'get_route',
  'get_stays',
  'get_timeline',
  'get_trip',
  'list_trips',
  'where_at',
]

/** A client of a server built for one tier, over a graph that records every query it is sent. */
async function connect(role: WosRole | undefined) {
  const reads: string[] = []
  const server = createWosMcpServer({
    graph: {
      read: async (cypher) => {
        reads.push(cypher)
        return []
      },
    },
    zones: { load: async () => [] },
    deletedEvents: noDeletes,
    hiddenTrips: hiddenTripsFor(role, noTrips),
    presign: async (key) => `https://stub/${key}`,
    role,
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: 'tier-test', version: '0.0.0' })
  await client.connect(clientTransport)
  return {
    client,
    reads,
    close: async () => {
      await client.close()
      await server.close()
    },
  }
}

describe('what each tier can call (§7.1)', () => {
  it.each(['friend', 'public', undefined] as const)(
    '%s lists the seven tools, without query_graph',
    async (role) => {
      const { client, close } = await connect(role)
      try {
        const { tools } = await client.listTools()
        expect(tools.map((tool) => tool.name).sort()).toEqual(SEVEN_TOOLS)
      } finally {
        await close()
      }
    },
  )

  it('owner lists eight tools, query_graph among them', async () => {
    const { client, close } = await connect('owner')
    try {
      const { tools } = await client.listTools()
      expect(tools.map((tool) => tool.name).sort()).toEqual([...SEVEN_TOOLS, 'query_graph'].sort())
    } finally {
      await close()
    }
  })

  it.each(['friend', 'public', undefined] as const)(
    '%s calling query_graph gets the unknown-tool error, and no query reaches the graph',
    async (role) => {
      const { client, reads, close } = await connect(role)
      try {
        const result = (await client.callTool({
          name: 'query_graph',
          arguments: { cypher: 'MATCH (g:Geo) RETURN toString(g.lat) AS a, toString(g.lon) AS b' },
        })) as CallToolResult
        expect(result.isError).toBe(true)
        expect(JSON.stringify(result.content)).toContain('Tool query_graph not found')
        expect(reads).toEqual([])
      } finally {
        await close()
      }
    },
  )

  it.each(['friend', 'public', undefined] as const)(
    'the instructions and graph://schema do not point %s at query_graph',
    async (role) => {
      const { client, close } = await connect(role)
      try {
        expect(client.getInstructions()).toContain('list_trips')
        expect(client.getInstructions()).not.toContain('query_graph')
        const { resources } = await client.listResources()
        const schema = resources.find((resource) => resource.uri === 'graph://schema')
        expect(schema?.description).not.toContain('query_graph')
        const { contents } = await client.readResource({ uri: 'graph://schema' })
        expect((contents[0] as { text: string }).text).not.toContain('query_graph')
      } finally {
        await close()
      }
    },
  )

  it('the instructions and graph://schema point the owner at query_graph', async () => {
    const { client, close } = await connect('owner')
    try {
      expect(client.getInstructions()).toContain('query_graph')
      const { resources } = await client.listResources()
      const schema = resources.find((resource) => resource.uri === 'graph://schema')
      expect(schema?.description).toContain('query_graph')
      const { contents } = await client.readResource({ uri: 'graph://schema' })
      expect((contents[0] as { text: string }).text).toContain('Notes for `query_graph`')
    } finally {
      await close()
    }
  })
})

const VIDEO_ROW = {
  event: {
    eventId: 'e-video',
    type: 'video',
    s3Key: 'assets/test-trip/clip.mov',
    mime: 'video/quicktime',
  },
  labels: ['Event', 'Video'],
  atLat: null,
  atLon: null,
}

const IMAGE_ROW = {
  event: {
    eventId: 'e-photo',
    type: 'photo',
    s3Key: 'assets/test-trip/pic.jpg',
    mime: 'image/jpeg',
  },
  labels: ['Event', 'Photo'],
  atLat: null,
  atLon: null,
}

async function callGetEvent(
  role: WosRole | undefined,
  row: Record<string, unknown>,
): Promise<{ payload: Record<string, unknown>; presigned: string[] }> {
  const presigned: string[] = []
  const server = createWosMcpServer({
    graph: { read: async () => [row] },
    zones: { load: async () => [] },
    deletedEvents: noDeletes,
    hiddenTrips: hiddenTripsFor(role, noTrips),
    presign: async (key) => {
      presigned.push(key)
      return `https://stub/${key}`
    },
    role,
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: 'role-test', version: '0.0.0' })
  await client.connect(clientTransport)
  try {
    const result = (await client.callTool({
      name: 'get_event',
      arguments: { eventId: row === VIDEO_ROW ? 'e-video' : 'e-photo' },
    })) as CallToolResult
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy()
    const first = result.content?.[0]
    if (first?.type !== 'text') throw new Error('get_event returned no text content')
    return { payload: JSON.parse(first.text) as Record<string, unknown>, presigned }
  } finally {
    await client.close()
    await server.close()
  }
}

describe('get_event presign gate by role (§7.1)', () => {
  it('owner gets a presigned URL for non-image attachments', async () => {
    const { payload, presigned } = await callGetEvent('owner', VIDEO_ROW)
    expect(payload.attachmentUrl).toContain('clip.mov')
    expect(payload.attachmentNote).toBeUndefined()
    expect(presigned).toEqual(['assets/test-trip/clip.mov'])
  })

  it.each(['friend', 'public'] as const)(
    '%s gets a note instead of a non-image presign',
    async (role) => {
      const { payload, presigned } = await callGetEvent(role, VIDEO_ROW)
      expect(payload.attachmentUrl).toBeUndefined()
      expect(payload.attachmentNote).toContain('owner-only')
      expect(presigned).toEqual([])
    },
  )

  it('an absent role is least-privileged: no non-image presign', async () => {
    const { payload, presigned } = await callGetEvent(undefined, VIDEO_ROW)
    expect(payload.attachmentUrl).toBeUndefined()
    expect(presigned).toEqual([])
  })

  it.each(['owner', 'friend', 'public'] as const)('%s gets image presigns', async (role) => {
    const { payload } = await callGetEvent(role, IMAGE_ROW)
    expect(payload.attachmentUrl).toContain('pic.jpg')
    expect(payload.attachmentExpiresInSec).toBe(900)
  })
})
