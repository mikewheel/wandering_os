import { describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { createWosMcpServer, type WosRole } from '../src/server.js'

/**
 * §7.1 presign gate by tier: only the owner may presign non-image
 * attachments — raw video/audio ride the pipeline un-re-encoded, so their
 * embedded device + GPS metadata was never stripped. friend and the
 * anonymous public tier get image links only.
 */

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
    hiddenTrips: { load: async () => new Set<string>() },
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
