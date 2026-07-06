import { describe, expect, it } from 'vitest'
import { atlasSchema, type AtlasTrip } from '../src/schema.js'
import {
  ATLAS_CACHE,
  ATLAS_KEY,
  ATLAS_WRITE_ATTEMPTS,
  publishAtlasStrays,
  replaceAtlasStrays,
  upsertAtlasTrip,
  type AtlasStrayPorts,
} from '../src/atlas.js'
import { publishTrip, type PublishPorts, type WebWriter } from '../src/core.js'
import type { StrayEvent, TripSnapshot } from '../src/source.js'
import { at, memoryWebWriter, type MemoryWebWriter } from './helpers.js'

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
  text: `stray ${n}`,
  lat: null,
  lon: null,
  s3Key: null,
})

const strayPorts = (writer: WebWriter): AtlasStrayPorts => ({
  strays: { loadStrays: async () => [strayRow(1)] },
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
    { lat: 37.7833, lon: -122.4021, t: Date.parse(at(5)) },
    { lat: 37.785, lon: -122.4, t: Date.parse(at(60)) },
  ],
  trackMeters: 264,
  stays: [],
  events: [
    { id: 'e1', type: 'note', t: at(10), text: 'hello', lat: null, lon: null, s3Key: null, replyTo: null },
  ],
  totalEvents: 3,
})

const tripPorts = (writer: WebWriter): PublishPorts => ({
  source: { load: async () => snapshot() },
  loadZones: async () => [],
  assets: { publishPhoto: async () => null },
  writer,
})

/**
 * Wrap a writer so that the FIRST read of atlas/data.json is immediately
 * followed by a rival write — the classic interleave: our writer computed its
 * next atlas from a snapshot that just went stale. The conditional put must
 * lose, re-read, and merge; a plain read-modify-write silently reverts the
 * rival's half.
 */
function interleaving(
  writer: MemoryWebWriter,
  rivalWrite: () => Promise<void>,
): WebWriter {
  let fired = false
  const fire = async (key: string) => {
    if (key !== ATLAS_KEY || fired) return
    fired = true
    await rivalWrite()
  }
  return {
    ...writer,
    async getJson(key) {
      const body = await writer.getJson(key)
      await fire(key)
      return body
    },
    async getJsonWithEtag(key) {
      const read = await writer.getJsonWithEtag(key)
      await fire(key)
      return read
    },
  }
}

describe('atlas/data.json two-writer interleave (conditional write, PRD §9.7)', () => {
  it('a trips-half upsert landing mid-flight is never reverted by the strays writer', async () => {
    const writer = memoryWebWriter()
    const racy = interleaving(writer, async () => {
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
    const racy = interleaving(writer, async () => {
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
      `atlas/data.json conditional write failed after ${ATLAS_WRITE_ATTEMPTS} attempts`,
    )
    expect(attempts).toBe(ATLAS_WRITE_ATTEMPTS)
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
