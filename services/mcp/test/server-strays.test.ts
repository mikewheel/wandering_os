import { describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { PrivacyZone } from '@wos/shared'
import { hiddenTripsFor } from '../src/hiddenTrips.js'
import { createWosMcpServer, type WosRole } from '../src/server.js'
import { ledgerOf, noDeletes } from './ledger.js'

/**
 * `get_event` on an event outside every trip. The homepage shows some of
 * these, its strays, and of each a type, a time, a place, an excerpt of the
 * text and its file. Friends and anonymous callers get the same of them and
 * nothing of the others; the owner gets every node whole.
 * tools.int.test.ts compares the answers with the homepage's own file.
 */

type Row = Record<string, unknown>

const TRIP = 'test-open-1'
const ID = '0197d2a6-0000-4000-8000-0000000000cc'
const T = '2026-08-20T15:00:00.000Z'

/** Everything the graph-writer can store on a node, besides what the homepage shows. */
const UNSHOWN = {
  t: Date.parse(T),
  seq: '01K3400000000000000000000A',
  tzOffsetMin: -420,
  streamSessionId: '0197d2a6-0000-4000-8000-0000000000dd',
  alt: 12.5,
  hAcc: 4.7,
  durationMin: 30,
  endT: Date.parse(T) + 1_800_000,
  activityType: 'swimming',
  gapStart: '2026-08-20T13:00:00.000Z',
  gapEnd: '2026-08-20T14:00:00.000Z',
  replyTo: '0197d2a6-0000-4000-8000-0000000000ee',
  transcript: 'what the recording says',
}

const nodeOf = (type: string, over: Row = {}): Row => ({
  eventId: ID,
  type,
  createdAt: T,
  text: 'by the ferry',
  lat: 47.6,
  lon: -122.33,
  ...UNSHOWN,
  ...over,
})

const HOME: PrivacyZone = {
  id: 'z-home',
  name: 'home',
  center: { lat: 47.6, lon: -122.33 },
  radiusM: 400,
  kind: 'home',
}

/** The answer of get_event on one tier, from a graph that holds one node, in a trip or in none. */
async function getEvent(
  role: WosRole | undefined,
  { node, labels, tripId = null }: { node: Row; labels: string[]; tripId?: string | null },
  zones: PrivacyZone[] = [],
): Promise<{ isError: boolean; text: string; presigned: string[] }> {
  const presigned: string[] = []
  const server = createWosMcpServer({
    graph: { read: async () => [{ event: node, labels, atLat: null, atLon: null, tripId }] },
    zones: { load: async () => zones },
    deletedEvents: noDeletes,
    hiddenTrips: hiddenTripsFor(role, ledgerOf([[TRIP, null]])),
    presign: async (key) => {
      presigned.push(key)
      return `https://stub/${key}`
    },
    role,
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: 'strays-test', version: '0.0.0' })
  await client.connect(clientTransport)
  try {
    const result = (await client.callTool({ name: 'get_event', arguments: { eventId: ID } })) as CallToolResult
    return { isError: result.isError === true, text: (result.content[0] as { text: string }).text, presigned }
  } finally {
    await client.close()
    await server.close()
  }
}

const NOTE = { node: nodeOf('note'), labels: ['Event', 'Note', 'Geo', 'Imported'] }

/** Events the homepage leaves out: each type that is not published, and a smoke-test note. */
const UNPUBLISHED: [string, string[]][] = [
  ['location', ['Event', 'Location', 'Geo']],
  ['location_stream', ['Event', 'Location', 'Geo']],
  ['sensor_snapshot', ['Event', 'Sensor']],
  ['bluetooth', ['Event', 'Bluetooth']],
  ['llm_exchange', ['Event', 'Llm']],
  ['stay', ['Event', 'Stay', 'Geo', 'Derived']],
  ['note', ['Event', 'Note', 'Synthetic']],
]

describe.each(['friend', 'public', undefined] as const)('get_event outside every trip, %s tier', (role) => {
  it.each(UNPUBLISHED)('a %s labelled %j reads as an unknown id', async (type, labels) => {
    const image = { s3Key: 'assets/stray/file.jpg', mime: 'image/jpeg' }
    expect(await getEvent(role, { node: nodeOf(type, image), labels })).toEqual({
      isError: true,
      text: `no event ${ID} is available`,
      presigned: [],
    })
  })

  it('a stray comes with what the homepage shows of it', async () => {
    const long = { ...NOTE, node: nodeOf('note', { text: `${'x'.repeat(200)} and the rest` }) }
    const answer = await getEvent(role, long)
    expect(JSON.parse(answer.text)).toEqual({
      event: { eventId: ID, type: 'note', createdAt: T, text: 'x'.repeat(200), lat: 47.6, lon: -122.33 },
    })
  })

  it('a stray inside a privacy zone looks like one without a place', async () => {
    const { lat: _lat, lon: _lon, ...placeless } = NOTE.node
    const inZone = await getEvent(role, NOTE, [HOME])
    expect(inZone).toEqual(await getEvent(role, { node: placeless, labels: ['Event', 'Note'] }, [HOME]))
    expect(JSON.parse(inZone.text)).toMatchObject({ event: { lat: null, lon: null } })
  })

  it('a stray photo comes with a link to it, and a stray voice note with neither link nor transcript', async () => {
    const photo = nodeOf('photo', { text: undefined, s3Key: 'assets/stray/pier.jpg', mime: 'image/jpeg' })
    const seen = await getEvent(role, { node: photo, labels: ['Event', 'Photo', 'Geo'] })
    expect(JSON.parse(seen.text)).toEqual({
      event: { eventId: ID, type: 'photo', createdAt: T, text: null, lat: 47.6, lon: -122.33 },
      attachmentUrl: 'https://stub/assets/stray/pier.jpg',
      attachmentExpiresInSec: 900,
    })

    const voice = nodeOf('audio', { s3Key: 'assets/stray/voice.m4a', mime: 'audio/mp4' })
    const heard = await getEvent(role, { node: voice, labels: ['Event', 'Audio', 'Geo'] })
    expect(JSON.parse(heard.text)).toEqual({
      event: { eventId: ID, type: 'audio', createdAt: T, text: 'by the ferry', lat: 47.6, lon: -122.33 },
      attachmentNote: expect.stringContaining('owner-only') as string,
    })
    expect(heard.presigned).toEqual([])
  })

  it('an event of a visible trip comes whole, whatever its type', async () => {
    for (const type of ['location', 'llm_exchange', 'note']) {
      const inTrip = { node: nodeOf(type, { text: 'x'.repeat(300) }), labels: ['Event'], tripId: TRIP }
      const answer = await getEvent(role, inTrip)
      expect(JSON.parse(answer.text)).toEqual({ event: inTrip.node, labels: ['Event'] })
    }
  })

  it('an event of a visible trip inside a privacy zone comes without its place, altitude and accuracy', async () => {
    const inTrip = { node: nodeOf('note'), labels: ['Event', 'Note', 'Geo'], tripId: TRIP }
    const answer = await getEvent(role, inTrip, [HOME])
    const { event } = JSON.parse(answer.text) as { event: Row }
    expect(event).toEqual({ ...inTrip.node, lat: null, lon: null, alt: null, hAcc: null })
  })
})

describe('get_event outside every trip, owner tier', () => {
  it.each([...UNPUBLISHED, ['note', NOTE.labels] as [string, string[]]])(
    'a %s labelled %j comes whole',
    async (type, labels) => {
      const node = nodeOf(type, { text: 'x'.repeat(300) })
      const answer = await getEvent('owner', { node, labels })
      expect(JSON.parse(answer.text)).toEqual({ event: node, labels })
    },
  )
})
