import { describe, expect, it } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb'
import {
  withheldReason,
  type Logger,
  type TripVisibilityState,
  type WithheldReason,
} from '@wos/shared'
import { createDdbVisibilityLoader } from '../src/aws.js'
import { publishTrip, type PublishPorts } from '../src/core.js'
import { ATLAS_KEY } from '../src/atlas.js'
import { atlasSchema } from '../src/schema.js'
import { TRIPS_INDEX_KEY, removeFromTripsIndex, upsertTripsIndex } from '../src/tripsIndex.js'
import type { TripSnapshot } from '../src/source.js'
import { at, beforeWriting, memoryWebWriter, sweepTrip, type MemoryWebWriter } from './helpers.js'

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
    { id: 'e1', type: 'note', t: at(10), seq: null, text: 'hello', lat: null, lon: null, s3Key: null, replyTo: null },
  ],
  others: [],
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
  ...(hidden !== undefined ? { withheldReason: async () => (hidden ? 'hidden' : null) } : {}),
})

/** The trips on the two public lists. */
const listed = (writer: MemoryWebWriter) => ({
  index: (writer.files.get(TRIPS_INDEX_KEY) as { trips: { id: string }[] }).trips.map((t) => t.id),
  atlas: atlasSchema.parse(writer.files.get(ATLAS_KEY)).trips.map((t) => t.id),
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
      withheldReason: async () => (checks++ !== 0 ? 'hidden' : null),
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

  it.each([`trips/${TRIP}/data.json`, `trips/${TRIP}/live.json`, TRIPS_INDEX_KEY, ATLAS_KEY])(
    'an unpublish that finishes right before the publish writes %s still takes down',
    async (key) => {
      // The DELETE sweeps the page and both lists once. Whatever the publish
      // writes after that sweep has to go too.
      const writer = memoryWebWriter()
      let hidden = false
      const unpublish = async () => {
        hidden = true
        await sweepTrip(writer, TRIP)
      }
      const result = await publishTrip(TRIP, {
        ...portsFor(beforeWriting(writer, key, unpublish)),
        withheldReason: async () => (hidden ? 'hidden' : null),
      })
      expect(result).toMatchObject({ status: 'hidden', reason: 'hidden' })
      expect([...writer.files.keys()].filter((file) => file.startsWith(`trips/${TRIP}/`))).toEqual([])
      expect(listed(writer)).toEqual({ index: [], atlas: [] })
    },
  )

  it('a deleted trip is taken down: the ledger loader answers deleted for its tombstone', async () => {
    const writer = memoryWebWriter()
    await publishTrip(TRIP, portsFor(writer, false)) // page + index entry exist
    writer.puts.length = 0
    const ddbMock = mockClient(DynamoDBDocumentClient)
    // a tombstone whose visibility was edited back by hand still withholds the trip
    ddbMock.on(GetCommand).resolves({
      Item: { pk: `TRIP#${TRIP}`, sk: 'STATE', visibility: 'visible', deletedAt: at(900) },
    })
    try {
      const result = await publishTrip(TRIP, {
        ...portsFor(writer),
        withheldReason: createDdbVisibilityLoader(DynamoDBDocumentClient.from(new DynamoDBClient({})), 'ledger'),
      })
      expect(result).toMatchObject({ status: 'hidden', reason: 'deleted' })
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

/**
 * A trip started with "Publish while live" off is held until it ends (PRD
 * §9.3). The ports read the real rule from @wos/shared over a STATE row the
 * test edits, the way the ledger changes between batches.
 */
describe('publishTrip holds a trip until it ends', () => {
  const OTHER = 'test-visible-1'
  const statePorts = (writer: PublishPorts['writer'], state: TripVisibilityState) => {
    const logs: { msg: string; fields?: Record<string, unknown> }[] = []
    const log: Logger = {
      debug: () => {},
      info: (msg, fields) => void logs.push({ msg, fields }),
      warn: () => {},
      error: () => {},
    }
    /** The trips the build loaded and the photos it encoded, by page directory. */
    const built = { loads: [] as string[], photos: [] as string[] }
    const photo = {
      id: 'p1',
      type: 'photo' as const,
      t: at(20),
      seq: null,
      text: null,
      lat: null,
      lon: null,
      s3Key: 'originals/p1.jpg',
      replyTo: null,
    }
    const ports: PublishPorts = {
      ...portsFor(writer),
      source: {
        load: async (tripId) => {
          built.loads.push(tripId)
          return { ...snapshot({ events: [...snapshot().events, photo], totalEvents: 2 }), tripId }
        },
      },
      assets: {
        publishPhoto: async (pageDir) => {
          built.photos.push(pageDir)
          return null
        },
      },
      withheldReason: async (tripId) => (tripId === TRIP ? withheldReason(state) : null),
      log,
    }
    return { ports, logs, built }
  }

  it('writes nothing for a held trip, builds nothing, and reports the reason', async () => {
    const writer = memoryWebWriter()
    const state: TripVisibilityState = { publishWhileLive: false }
    const { ports, logs, built } = statePorts(writer, state)
    await publishTrip(OTHER, ports) // seeds trips/index.json and the atlas
    expect(built).toEqual({ loads: [OTHER], photos: [`trips/${OTHER}`] })
    const seeded = writer.puts.length

    const result = await publishTrip(TRIP, ports)
    // the check before the build withholds the trip: no load, no photo encoded
    expect(built).toEqual({ loads: [OTHER], photos: [`trips/${OTHER}`] })
    expect(result).toEqual({
      tripId: TRIP,
      status: 'hidden',
      reason: 'held',
      deletedObjects: 0,
      indexUpdated: false,
    })
    expect(writer.puts.slice(seeded)).toEqual([])
    expect([...writer.files.keys()].filter((key) => key.startsWith(`trips/${TRIP}/`))).toEqual([])
    expect(listed(writer)).toEqual({ index: [OTHER], atlas: [OTHER] })
    expect(logs.find((l) => l.msg === 'held — takedown enforced instead of publish')?.fields).toMatchObject({
      tripId: TRIP,
      reason: 'held',
    })
  })

  it('publishes the same trip once trip_end has stored endedAt', async () => {
    const writer = memoryWebWriter()
    const state: TripVisibilityState = { publishWhileLive: false }
    const { ports } = statePorts(writer, state)
    expect((await publishTrip(TRIP, ports)).status).toBe('hidden')

    state.endedAt = at(60)
    const result = await publishTrip(TRIP, ports)
    expect(result.status).toBe('live')
    expect(writer.files.has(`trips/${TRIP}/data.json`)).toBe(true)
    expect(writer.files.has(`trips/${TRIP}/live.json`)).toBe(true)
    expect(listed(writer)).toEqual({ index: [TRIP], atlas: [TRIP] })
  })

  it('publishes the same trip once the owner has released it', async () => {
    const writer = memoryWebWriter()
    const state: TripVisibilityState = { publishWhileLive: false }
    const { ports } = statePorts(writer, state)
    await publishTrip(TRIP, ports)
    state.holdReleasedAt = at(30)
    expect((await publishTrip(TRIP, ports)).status).toBe('live')
  })

  it('a held trip that is also hidden reports hidden, which outlasts the trip', async () => {
    const writer = memoryWebWriter()
    const { ports, logs } = statePorts(writer, { publishWhileLive: false, visibility: 'hidden' })
    expect(await publishTrip(TRIP, ports)).toMatchObject({ status: 'hidden', reason: 'hidden' })
    expect(logs.map((l) => l.msg)).toContain('hidden — takedown enforced instead of publish')
  })

  it('a hold stored during the build wins over the publish that started before it', async () => {
    const writer = memoryWebWriter()
    let checks = 0
    const ports: PublishPorts = {
      ...portsFor(writer),
      withheldReason: async (): Promise<WithheldReason | null> => (checks++ === 0 ? null : 'held'),
    }
    expect(await publishTrip(TRIP, ports)).toMatchObject({ status: 'hidden', reason: 'held' })
    expect(writer.puts.filter((p) => p.key.startsWith(`trips/${TRIP}/`))).toEqual([])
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
