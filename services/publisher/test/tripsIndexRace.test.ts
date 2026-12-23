import { describe, expect, it } from 'vitest'
import { publishTrip, type PublishPorts, type WebWriter } from '../src/core.js'
import type { TripsIndexEntry } from '../src/schema.js'
import type { TripSnapshot } from '../src/source.js'
import {
  TRIPS_INDEX_CACHE,
  TRIPS_INDEX_KEY,
  removeFromTripsIndex,
  upsertTripsIndex,
} from '../src/tripsIndex.js'
import { WRITE_ATTEMPTS } from '../src/updateJson.js'
import { at, interleaving, memoryWebWriter, type MemoryWebWriter } from './helpers.js'

/** Three trips: one is published, one is taken down, one is somebody else's write. */
const SHOWN = 'test-shown-1'
const HIDDEN = 'test-hidden-1'
const OTHER = 'test-other-1'

const snapshotOf = (tripId: string): TripSnapshot => ({
  tripId,
  name: `Name of ${tripId}`,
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
})

const entryOf = (tripId: string): TripsIndexEntry => ({
  id: tripId,
  name: `Name of ${tripId}`,
  startedAt: at(0),
  endedAt: null,
  status: 'live',
})

const portsFor = (writer: WebWriter): PublishPorts => ({
  source: { load: async (tripId) => snapshotOf(tripId) },
  loadZones: async () => [],
  assets: { publishPhoto: async () => null },
  writer,
  withheldReason: async (tripId) => (tripId === HIDDEN ? 'hidden' : null),
})

const seeded = async (...tripIds: string[]): Promise<MemoryWebWriter> => {
  const writer = memoryWebWriter()
  if (tripIds.length > 0) await writer.putJson(TRIPS_INDEX_KEY, { trips: tripIds.map(entryOf) }, TRIPS_INDEX_CACHE)
  return writer
}

const listed = (writer: MemoryWebWriter): string[] =>
  (writer.files.get(TRIPS_INDEX_KEY) as { trips: { id: string }[] }).trips.map((t) => t.id).sort()

/** What another publisher, or the API's DELETE, does to the index. */
const rivalRemoves = async (writer: MemoryWebWriter, tripId: string) => {
  const { index } = removeFromTripsIndex(await writer.getJson(TRIPS_INDEX_KEY), tripId)
  await writer.putJson(TRIPS_INDEX_KEY, index, TRIPS_INDEX_CACHE)
}
const rivalAdds = async (writer: MemoryWebWriter, tripId: string) => {
  const { index } = upsertTripsIndex(await writer.getJson(TRIPS_INDEX_KEY), entryOf(tripId))
  await writer.putJson(TRIPS_INDEX_KEY, index, TRIPS_INDEX_CACHE)
}

describe('trips/index.json with another write between the read and the write', () => {
  it('a publish keeps the takedown of another trip', async () => {
    const writer = await seeded(HIDDEN)
    const racy = interleaving(writer, TRIPS_INDEX_KEY, () => rivalRemoves(writer, HIDDEN))
    await publishTrip(SHOWN, portsFor(racy))
    expect(listed(writer)).toEqual([SHOWN])
  })

  it('a takedown keeps the publish of another trip', async () => {
    const writer = await seeded(HIDDEN)
    const racy = interleaving(writer, TRIPS_INDEX_KEY, () => rivalAdds(writer, OTHER))
    await expect(publishTrip(HIDDEN, portsFor(racy))).resolves.toMatchObject({
      status: 'hidden',
      indexUpdated: true,
    })
    expect(listed(writer)).toEqual([OTHER])
  })

  it('the first publish of all keeps an index that another trip has just created', async () => {
    const writer = await seeded()
    const racy = interleaving(writer, TRIPS_INDEX_KEY, () => rivalAdds(writer, OTHER))
    await publishTrip(SHOWN, portsFor(racy))
    expect(listed(writer)).toEqual([OTHER, SHOWN])
  })

  it.each([
    ['publish', SHOWN],
    ['takedown', HIDDEN],
  ])('a %s that keeps losing fails after the last attempt, so its caller runs it again', async (_, tripId) => {
    const writer = await seeded(HIDDEN)
    let reads = 0
    const contested: WebWriter = {
      ...writer,
      async getJsonWithEtag(key) {
        if (key === TRIPS_INDEX_KEY) reads += 1
        return writer.getJsonWithEtag(key)
      },
      putJsonIf: async (key, ...rest) => (key === TRIPS_INDEX_KEY ? false : writer.putJsonIf(key, ...rest)),
    }
    await expect(publishTrip(tripId, portsFor(contested))).rejects.toThrow(
      `trips/index.json conditional write failed after ${WRITE_ATTEMPTS} attempts`,
    )
    expect(reads).toBe(WRITE_ATTEMPTS)

    await publishTrip(tripId, portsFor(writer))
    expect(listed(writer)).toEqual(tripId === HIDDEN ? [] : [HIDDEN, SHOWN])
  })
})
