import { describe, expect, it } from 'vitest'
import { liveJsonSchema, tripsIndexSchema, type TripsIndexEntry } from '../src/schema.js'
import { TRIPS_INDEX_CACHE, TRIPS_INDEX_KEY, upsertTripsIndex } from '../src/tripsIndex.js'
import { publishTrip, type PublishPorts } from '../src/core.js'
import type { TripSnapshot } from '../src/source.js'
import { at, memoryWebWriter } from './helpers.js'

const entry = (over: Partial<TripsIndexEntry> = {}): TripsIndexEntry => ({
  id: 'test-trip-1',
  name: 'SF · Jul 2026',
  startedAt: '2026-07-02T15:05:00.000Z',
  endedAt: null,
  status: 'live',
  ...over,
})

describe('trips index contract (friend-facing, CLAUDE.md privacy invariant)', () => {
  it('accepts exactly id/name/date-range/status', () => {
    expect(tripsIndexSchema.safeParse({ trips: [entry()] }).success).toBe(true)
    expect(
      tripsIndexSchema.safeParse({
        trips: [entry({ status: 'archived', endedAt: '2026-07-04T10:00:00.000Z' })],
      }).success,
    ).toBe(true)
  })

  it('is strict: device metadata and coordinates are structurally rejected', () => {
    expect(
      tripsIndexSchema.safeParse({ trips: [{ ...entry(), deviceId: 'iphone-15' }] }).success,
    ).toBe(false)
    expect(
      tripsIndexSchema.safeParse({ trips: [{ ...entry(), coords: [-122.4, 37.78] }] }).success,
    ).toBe(false)
    expect(tripsIndexSchema.safeParse({ trips: [entry()], meta: {} }).success).toBe(false)
  })
})

describe('upsertTripsIndex', () => {
  it('creates the index from nothing (absent object → first entry)', () => {
    const { index, changed } = upsertTripsIndex(null, entry())
    expect(changed).toBe(true)
    expect(index).toEqual({ trips: [entry()] })
  })

  it('is idempotent: re-upserting an identical entry reports no change', () => {
    const first = upsertTripsIndex(null, entry())
    const second = upsertTripsIndex(first.index, entry())
    expect(second.changed).toBe(false)
    expect(second.index).toEqual(first.index)
  })

  it('updates in place on trip_end: status + endedAt replace the live entry', () => {
    const live = upsertTripsIndex(null, entry())
    const ended = entry({ status: 'archived', endedAt: '2026-07-04T10:00:00.000Z' })
    const { index, changed } = upsertTripsIndex(live.index, ended)
    expect(changed).toBe(true)
    expect(index.trips).toEqual([ended])
  })

  it('keeps newest-first order by startedAt', () => {
    const older = entry({ id: 'test-older', startedAt: '2026-06-01T00:00:00.000Z' })
    const newer = entry({ id: 'test-newer', startedAt: '2026-07-01T00:00:00.000Z' })
    const a = upsertTripsIndex(null, older)
    const b = upsertTripsIndex(a.index, newer)
    expect(b.index.trips.map((t) => t.id)).toEqual(['test-newer', 'test-older'])
  })

  it('salvages valid entries from a corrupt index instead of failing the publish', () => {
    const good = entry({ id: 'test-survivor' })
    const corrupt = { trips: [good, { junk: true }, 42] }
    const { index, changed } = upsertTripsIndex(corrupt, entry())
    expect(changed).toBe(true)
    expect(index.trips.map((t) => t.id).sort()).toEqual(['test-survivor', 'test-trip-1'])
  })

  it('starts fresh when the existing object is not an index at all', () => {
    const { index } = upsertTripsIndex('not an index', entry())
    expect(index).toEqual({ trips: [entry()] })
  })
})

// ---------------------------------------------------------------------------
// publishTrip wiring — the shared core maintains the index, so BOTH the
// final-pass publisher and the live-publisher keep it current.
// ---------------------------------------------------------------------------

const snapshot = (over: Partial<TripSnapshot> = {}): TripSnapshot => ({
  tripId: 'test-trip-1',
  name: 'SF · Jul 2026',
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

const portsFor = (writer: PublishPorts['writer'], snap: TripSnapshot): PublishPorts => ({
  source: { load: async () => snap },
  loadZones: async () => [],
  assets: { publishPhoto: async () => null },
  writer,
})

describe('publishTrip maintains trips/index.json (PRD §9.2/§9.3)', () => {
  it('upserts the entry next to data/live with the mutable 30 s cache class', async () => {
    const writer = memoryWebWriter()
    await publishTrip('test-trip-1', portsFor(writer, snapshot()))

    const put = writer.puts.find((p) => p.key === TRIPS_INDEX_KEY)
    expect(put).toBeDefined()
    expect(put!.cacheControl).toBe(TRIPS_INDEX_CACHE)
    const index = tripsIndexSchema.parse(writer.files.get(TRIPS_INDEX_KEY))
    expect(index.trips).toEqual([
      {
        id: 'test-trip-1',
        name: 'SF · Jul 2026',
        startedAt: at(0),
        endedAt: null,
        status: 'live',
        lastEventAt: liveJsonSchema.parse(writer.files.get('trips/test-trip-1/live.json')).lastEventAt,
      },
    ])
  })

  it('re-publishing an unchanged trip rewrites nothing (duplicate-delivery safe)', async () => {
    const writer = memoryWebWriter()
    await publishTrip('test-trip-1', portsFor(writer, snapshot()))
    await publishTrip('test-trip-1', portsFor(writer, snapshot()))
    expect(writer.puts.filter((p) => p.key === TRIPS_INDEX_KEY)).toHaveLength(1)
  })

  it('trip_end flips the entry to archived with the end date', async () => {
    const writer = memoryWebWriter()
    await publishTrip('test-trip-1', portsFor(writer, snapshot()))
    await publishTrip(
      'test-trip-1',
      portsFor(writer, snapshot({ status: 'archived', endedAt: at(720) })),
    )
    const index = tripsIndexSchema.parse(writer.files.get(TRIPS_INDEX_KEY))
    expect(index.trips).toEqual([
      {
        id: 'test-trip-1',
        name: 'SF · Jul 2026',
        startedAt: at(0),
        endedAt: at(720),
        status: 'archived',
        lastEventAt: at(10),
      },
    ])
  })

  it('a second trip joins the index without disturbing the first', async () => {
    const writer = memoryWebWriter()
    await publishTrip('test-trip-1', portsFor(writer, snapshot()))
    await publishTrip(
      'test-trip-2',
      portsFor(
        writer,
        snapshot({ tripId: 'test-trip-2', name: 'LA · Aug 2026', startedAt: at(100_000) }),
      ),
    )
    const index = tripsIndexSchema.parse(writer.files.get(TRIPS_INDEX_KEY))
    expect(index.trips.map((t) => t.id)).toEqual(['test-trip-2', 'test-trip-1'])
  })
})
