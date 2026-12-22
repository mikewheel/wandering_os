import { describe, expect, it } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb'
import { createDdbVisibilityLoader } from '../src/aws.js'
import { publishTrip, type PublishPorts } from '../src/core.js'
import { TRIPS_INDEX_KEY, removeFromTripsIndex, upsertTripsIndex } from '../src/tripsIndex.js'
import type { TripSnapshot } from '../src/source.js'
import { at, memoryWebWriter } from './helpers.js'

const TRIP = 'test-hidden-1'

const snapshot = (over: Partial<TripSnapshot> = {}): TripSnapshot => ({
  tripId: TRIP,
  name: 'Hidden · Jul 2026',
  startedAt: at(0),
  endedAt: null,
  summary: null,
  status: 'live',
  tzOffsetMin: -420,
  track: [],
  trackMeters: 0,
  stays: [],
  events: [
    { id: 'e1', type: 'note', t: at(10), text: 'hello', lat: null, lon: null, s3Key: null, replyTo: null },
  ],
  totalEvents: 1,
  ...over,
})

const portsFor = (
  writer: PublishPorts['writer'],
  hidden?: boolean,
): PublishPorts => ({
  source: { load: async () => snapshot() },
  loadZones: async () => [],
  assets: { publishPhoto: async () => null },
  writer,
  ...(hidden !== undefined ? { isTripHidden: async () => hidden } : {}),
})

/**
 * UNPUBLISH plan step 3 (docs/UNPUBLISH_PLAN.md): publishTrip reads the ledger
 * visibility overlay FIRST — a hidden trip must produce zero web writes, and a
 * stray publish re-hides (deletes residuals) instead of re-exposing.
 */
describe('publishTrip visibility guard (hide, don’t delete)', () => {
  it('refuses to publish a hidden trip: zero web writes', async () => {
    const writer = memoryWebWriter()
    const result = await publishTrip(TRIP, portsFor(writer, true))
    expect(result.status).toBe('hidden')
    expect(writer.puts.filter((p) => p.key.startsWith(`trips/${TRIP}/`))).toHaveLength(0)
  })

  it('self-heals: deletes residual trips/<id>/* objects instead of writing', async () => {
    const writer = memoryWebWriter()
    // simulate a previously-published page left behind
    await writer.putJson(`trips/${TRIP}/data.json`, { stale: true }, 'public, max-age=30')
    await writer.putJson(`trips/${TRIP}/live.json`, { stale: true }, 'no-cache')

    const result = await publishTrip(TRIP, portsFor(writer, true))
    expect(writer.deletes).toEqual([`trips/${TRIP}/`])
    expect(writer.files.has(`trips/${TRIP}/data.json`)).toBe(false)
    expect(writer.files.has(`trips/${TRIP}/live.json`)).toBe(false)
    expect(result).toMatchObject({ tripId: TRIP, status: 'hidden', deletedObjects: 2 })
  })

  it('removes the hidden trip from trips/index.json', async () => {
    const writer = memoryWebWriter()
    await publishTrip(TRIP, portsFor(writer, false)) // seeds the index entry
    await publishTrip(TRIP, portsFor(writer, true))
    const index = writer.files.get(TRIPS_INDEX_KEY) as { trips: { id: string }[] }
    expect(index.trips.find((t) => t.id === TRIP)).toBeUndefined()
  })

  it('does not rewrite the index when the trip was never listed (idempotent)', async () => {
    const writer = memoryWebWriter()
    await publishTrip(TRIP, portsFor(writer, true))
    await publishTrip(TRIP, portsFor(writer, true))
    expect(writer.puts.filter((p) => p.key === TRIPS_INDEX_KEY)).toHaveLength(0)
  })

  it('an unpublish landing during the slow build still takes down — visibility is re-checked before any web write', async () => {
    // The owner DELETEs while a publish is mid-flight (source load + sharp
    // runs minutes). The initial check saw `visible`; writing anyway would
    // resurrect the page seconds after the takedown swept it.
    const writer = memoryWebWriter()
    await publishTrip(TRIP, portsFor(writer, false)) // page + index entry exist
    writer.puts.length = 0
    writer.deletes.length = 0

    let checks = 0
    const ports: PublishPorts = {
      ...portsFor(writer),
      // first read (pre-build) sees visible; the re-read (post-build) sees the
      // unpublish that landed mid-flight
      isTripHidden: async () => checks++ !== 0,
    }
    const result = await publishTrip(TRIP, ports)

    expect(result.status).toBe('hidden')
    expect(checks).toBeGreaterThanOrEqual(2)
    expect(writer.puts.filter((p) => p.key.startsWith(`trips/${TRIP}/`))).toHaveLength(0)
    // the takedown branch ran instead: residuals swept, index entry dropped
    expect(writer.deletes).toEqual([`trips/${TRIP}/`])
    expect(writer.files.has(`trips/${TRIP}/data.json`)).toBe(false)
    const index = writer.files.get(TRIPS_INDEX_KEY) as { trips: { id: string }[] }
    expect(index.trips.find((t) => t.id === TRIP)).toBeUndefined()
  })

  it('a deleted trip is taken down: the ledger loader answers hidden for its tombstone', async () => {
    const writer = memoryWebWriter()
    await publishTrip(TRIP, portsFor(writer, false)) // page + index entry exist
    writer.puts.length = 0
    const ddbMock = mockClient(DynamoDBDocumentClient)
    // a tombstone whose visibility was edited back by hand still hides the trip
    ddbMock.on(GetCommand).resolves({
      Item: { pk: `TRIP#${TRIP}`, sk: 'STATE', visibility: 'public', deletedAt: at(900) },
    })
    try {
      const result = await publishTrip(TRIP, {
        ...portsFor(writer),
        isTripHidden: createDdbVisibilityLoader(DynamoDBDocumentClient.from(new DynamoDBClient({})), 'ledger'),
      })
      expect(result.status).toBe('hidden')
    } finally {
      ddbMock.restore()
    }
    expect(writer.puts.filter((p) => p.key.startsWith(`trips/${TRIP}/`))).toHaveLength(0)
    expect(writer.files.has(`trips/${TRIP}/data.json`)).toBe(false)
    const index = writer.files.get(TRIPS_INDEX_KEY) as { trips: { id: string }[] }
    expect(index.trips.find((t) => t.id === TRIP)).toBeUndefined()
  })

  it('a visible trip publishes exactly as before', async () => {
    const writer = memoryWebWriter()
    const result = await publishTrip(TRIP, portsFor(writer, false))
    expect(result.status).toBe('live')
    expect(writer.files.has(`trips/${TRIP}/data.json`)).toBe(true)
    expect(writer.deletes).toHaveLength(0)
  })

  it('ports without a visibility loader behave as always-visible (CLI back-compat)', async () => {
    const writer = memoryWebWriter()
    const result = await publishTrip(TRIP, portsFor(writer))
    expect(result.status).toBe('live')
    expect(writer.files.has(`trips/${TRIP}/data.json`)).toBe(true)
  })
})

describe('removeFromTripsIndex', () => {
  const entry = {
    id: TRIP,
    name: 'Hidden · Jul 2026',
    startedAt: at(0),
    endedAt: null,
    status: 'live' as const,
  }

  it('drops the entry and reports the change', () => {
    const seeded = upsertTripsIndex(null, entry)
    const { index, changed } = removeFromTripsIndex(seeded.index, TRIP)
    expect(changed).toBe(true)
    expect(index.trips).toEqual([])
  })

  it('is a no-op on an index that never listed the trip', () => {
    const { index, changed } = removeFromTripsIndex({ trips: [] }, TRIP)
    expect(changed).toBe(false)
    expect(index.trips).toEqual([])
  })

  it('leaves other trips untouched', () => {
    const other = { ...entry, id: 'test-other' }
    const seeded = upsertTripsIndex(upsertTripsIndex(null, entry).index, other)
    const { index } = removeFromTripsIndex(seeded.index, TRIP)
    expect(index.trips.map((t) => t.id)).toEqual(['test-other'])
  })

  it('salvages a corrupt index the same way upsert does', () => {
    const { index, changed } = removeFromTripsIndex('not an index', TRIP)
    expect(changed).toBe(false)
    expect(index).toEqual({ trips: [] })
  })
})
