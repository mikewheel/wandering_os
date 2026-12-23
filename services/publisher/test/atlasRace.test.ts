import { describe, expect, it } from 'vitest'
import { atlasSchema, type AtlasTrip } from '../src/schema.js'
import {
  ATLAS_CACHE,
  ATLAS_KEY,
  publishAtlasStrays,
  rebuildAtlas,
  replaceAtlasStrays,
  upsertAtlasTrip,
  type AtlasRebuildPorts,
  type AtlasStrayPorts,
} from '../src/atlas.js'
import { publishTrip, type PublishPorts, type WebWriter } from '../src/core.js'
import type { StrayEvent, TripSnapshot } from '../src/source.js'
import { WRITE_ATTEMPTS } from '../src/updateJson.js'
import { at, beforeWriting, interleaving, memoryWebWriter, sweepTrip } from './helpers.js'

const GEN = '2026-07-06T12:00:00.000Z'

const rivalEntry: AtlasTrip = {
  id: 'test-rival',
  name: 'Rival · Jul 2026',
  status: 'archived',
  startedAt: at(0),
  endedAt: at(3600),
  bbox: null,
  route: null,
  counts: { events: 3, photos: 0 },
}

const strayRow = (n: number): StrayEvent => ({
  id: `e-stray-${n}`,
  type: 'note',
  t: at(n * 60),
  seq: null,
  text: `stray ${n}`,
  lat: null,
  lon: null,
  s3Key: null,
})

const strayPorts = (writer: WebWriter): AtlasStrayPorts => ({
  strays: { loadStrays: async () => ({ strays: [strayRow(1)] }) },
  loadZones: async () => [],
  assets: { publishPhoto: async () => null },
  writer,
})

const snapshot = (): TripSnapshot => ({
  tripId: 'test-trip-1',
  name: 'SF · Jul 2026',
  startedAt: at(0),
  endedAt: null,
  summary: null,
  status: 'live',
  tzOffsetMin: -420,
  track: [
    { id: 'f1', type: 'location', lat: 37.7833, lon: -122.4021, t: Date.parse(at(5)), seq: null },
    { id: 'f2', type: 'location', lat: 37.785, lon: -122.4, t: Date.parse(at(60)), seq: null },
  ],
  trackMeters: 264,
  stays: [],
  events: [
    { id: 'e1', type: 'note', t: at(10), seq: null, text: 'hello', lat: null, lon: null, s3Key: null, replyTo: null },
  ],
  others: [],
  totalEvents: 3,
})

const tripPorts = (writer: WebWriter): PublishPorts => ({
  source: { load: async () => snapshot() },
  loadZones: async () => [],
  assets: { publishPhoto: async () => null },
  writer,
})

describe('atlas/data.json two-writer interleave (conditional write, PRD §9.7)', () => {
  it('a trips-half upsert landing mid-flight is never reverted by the strays writer', async () => {
    const writer = memoryWebWriter()
    const racy = interleaving(writer, ATLAS_KEY, async () => {
      // a concurrent publishTrip lands its trip entry AFTER our read
      const { atlas } = upsertAtlasTrip(await writer.getJson(ATLAS_KEY), 'test-rival', rivalEntry, GEN)
      await writer.putJson(ATLAS_KEY, atlas, ATLAS_CACHE)
    })

    await publishAtlasStrays(strayPorts(racy))

    const atlas = atlasSchema.parse(writer.files.get(ATLAS_KEY))
    expect(atlas.trips.map((t) => t.id)).toEqual(['test-rival']) // survived the race
    expect(atlas.strays.map((s) => s.eventId)).toEqual(['e-stray-1'])
  })

  it("a strays-half regeneration landing mid-flight is never reverted by publishTrip's upsert", async () => {
    const writer = memoryWebWriter()
    const racy = interleaving(writer, ATLAS_KEY, async () => {
      // a concurrent live-publisher invocation rewrites the strays AFTER our read
      const { atlas } = replaceAtlasStrays(
        await writer.getJson(ATLAS_KEY),
        [{ eventId: 'e-stray-9', type: 'note', t: at(90), coords: null, text: 'racing', asset: null, thumb: null }],
        GEN,
      )
      await writer.putJson(ATLAS_KEY, atlas, ATLAS_CACHE)
    })

    await publishTrip('test-trip-1', tripPorts(racy))

    const atlas = atlasSchema.parse(writer.files.get(ATLAS_KEY))
    expect(atlas.strays.map((s) => s.eventId)).toEqual(['e-stray-9']) // survived the race
    expect(atlas.trips.map((t) => t.id)).toEqual(['test-trip-1'])
  })

  it('retries are bounded: a write that keeps losing surfaces after the attempt budget', async () => {
    const writer = memoryWebWriter()
    let attempts = 0
    const contested: WebWriter = {
      ...writer,
      async getJsonWithEtag(key) {
        attempts += 1
        return writer.getJsonWithEtag(key)
      },
      async putJsonIf() {
        return false // every conditional write loses its race
      },
    }

    await expect(publishAtlasStrays(strayPorts(contested))).rejects.toThrow(
      `atlas/data.json conditional write failed after ${WRITE_ATTEMPTS} attempts`,
    )
    expect(attempts).toBe(WRITE_ATTEMPTS)
  })

  it('the changed gate still wins: an identical regeneration never writes at all', async () => {
    const writer = memoryWebWriter()
    await publishAtlasStrays(strayPorts(writer))
    const before = writer.puts.filter((p) => p.key === ATLAS_KEY).length

    const result = await publishAtlasStrays(strayPorts(writer))
    expect(result.changed).toBe(false)
    expect(writer.puts.filter((p) => p.key === ATLAS_KEY)).toHaveLength(before)
  })
})

/**
 * `just publish --atlas` loads every trip before it writes the map, so a
 * publish or a takedown can start and finish while it runs.
 */
describe('a rebuild of the atlas with another writer at work', () => {
  const FIRST = 'test-first-1'
  const SECOND = 'test-second-1'
  const NEW = 'test-new-1'

  /** A bucket, a ledger and a graph. The rebuild loads FIRST and then SECOND. */
  const world = () => {
    const writer = memoryWebWriter()
    const hidden = new Set<string>()
    const ended = new Set<string>()
    const ports = {
      ...tripPorts(writer),
      source: {
        load: async (tripId: string): Promise<TripSnapshot> => ({
          ...snapshot(),
          tripId,
          ...(ended.has(tripId) ? { status: 'archived' as const, endedAt: at(3600) } : {}),
        }),
      },
      withheldReason: async (tripId: string) => (hidden.has(tripId) ? ('hidden' as const) : null),
      strays: { loadStrays: async () => ({ strays: [] }) },
      trips: { listTripIds: async () => [FIRST, SECOND] },
    } satisfies AtlasRebuildPorts & PublishPorts
    /** The rebuild, with `rival` at work once it has loaded FIRST and turns to SECOND. */
    const rebuildDuring = (rival: () => Promise<unknown>, over: Partial<AtlasRebuildPorts> = {}) =>
      rebuildAtlas({
        ...ports,
        source: {
          load: async (tripId) => {
            if (tripId === SECOND) await rival()
            return ports.source.load(tripId)
          },
        },
        ...over,
      })
    /** The API's DELETE: the ledger first, then the bucket. */
    const takeDown = async (tripId: string) => {
      hidden.add(tripId)
      await sweepTrip(writer, tripId)
    }
    const map = () => atlasSchema.parse(writer.files.get(ATLAS_KEY)).trips
    return { writer, ports, ended, rebuildDuring, takeDown, map }
  }
  const idsOn = (trips: AtlasTrip[]) => trips.map((trip) => trip.id).sort()

  it.each([
    ['on the map', true],
    ['not on the map yet', false],
  ])('leaves out a trip taken down while the next one loads, %s before', async (_, listed) => {
    const { ports, rebuildDuring, takeDown, map } = world()
    if (listed) await publishTrip(FIRST, ports)
    const result = await rebuildDuring(() => takeDown(FIRST))
    expect(idsOn(map())).toEqual([SECOND])
    expect(result.trips).toBe(1)
  })

  it.each([
    ['on the map', true],
    ['not on the map yet', false],
  ])('leaves out a trip taken down right before the map is written, %s before', async (_, listed) => {
    const { writer, ports, takeDown, map } = world()
    if (listed) await publishTrip(FIRST, ports)
    const result = await rebuildAtlas({
      ...ports,
      writer: beforeWriting(writer, ATLAS_KEY, () => takeDown(FIRST)),
    })
    expect(idsOn(map())).toEqual([SECOND])
    expect(result.trips).toBe(1)
  })

  it('keeps a trip published for the first time meanwhile', async () => {
    const { ports, rebuildDuring, map } = world()
    await rebuildDuring(() => publishTrip(NEW, ports))
    expect(idsOn(map())).toEqual([FIRST, NEW, SECOND])
  })

  describe('a trip without a trip_start whose first publish finishes meanwhile', () => {
    /** The graph lists NEW, and nothing but its publish says that it may be shown. */
    const early: Partial<AtlasRebuildPorts> = {
      trips: { listTripIds: async () => [NEW, FIRST, SECOND] },
      tripStarted: async (tripId) => tripId !== NEW,
    }

    it('stays when the trips are loading by then', async () => {
      const { ports, rebuildDuring, map } = world()
      await rebuildDuring(() => publishTrip(NEW, ports), early)
      expect(idsOn(map())).toEqual([FIRST, NEW, SECOND])
    })

    it('stays when the rebuild has read one of the two lists by then', async () => {
      const { writer, ports, map } = world()
      let reads = 0
      const getJson = async (key: string) => {
        const body = await writer.getJson(key)
        if (reads++ === 0) await publishTrip(NEW, ports)
        return body
      }
      await rebuildAtlas({ ...ports, ...early, writer: { ...writer, getJson } })
      expect(idsOn(map())).toEqual([FIRST, NEW, SECOND])
    })
  })

  it('keeps what a later publish of a trip it had already loaded wrote', async () => {
    const { ports, ended, rebuildDuring, map } = world()
    await publishTrip(FIRST, ports)
    await rebuildDuring(() => {
      ended.add(FIRST)
      return publishTrip(FIRST, ports)
    })
    expect(map().find((trip) => trip.id === FIRST)).toMatchObject({ status: 'archived', endedAt: at(3600) })
  })

  it('replaces the placeholders of a map that the first stray creates meanwhile', async () => {
    const { writer, ports, rebuildDuring, map } = world()
    await publishTrip(FIRST, ports)
    writer.files.delete(ATLAS_KEY) // FIRST was published before the site had a map
    await rebuildDuring(() => publishAtlasStrays(strayPorts(writer)))
    expect(map().map(({ id, counts, route }) => ({ id, events: counts.events, mapped: route !== null }))).toEqual([
      { id: FIRST, events: 1, mapped: true },
      { id: SECOND, events: 1, mapped: true },
    ])
  })

  it('drops an entry whose trip is gone, in one write', async () => {
    const { writer, ports, map } = world()
    const { atlas } = upsertAtlasTrip(null, rivalEntry.id, rivalEntry, GEN)
    await writer.putJson(ATLAS_KEY, atlas, ATLAS_CACHE)
    await rebuildAtlas(ports)
    expect(idsOn(map())).toEqual([FIRST, SECOND])
    expect(writer.puts.filter(({ key }) => key === ATLAS_KEY)).toHaveLength(2)
  })
})
