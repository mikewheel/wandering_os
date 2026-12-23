import { describe, expect, it } from 'vitest'
import type { Envelope } from '@wos/shared'
import type { AssetStore, PublishedMediaFiles } from '../src/assets.js'
import { publishAtlasStrays } from '../src/atlas.js'
import { publishTrip } from '../src/core.js'
import { atlasSchema, dataJsonSchema } from '../src/schema.js'
import { buildSnapshotFromEnvelopes, strayEventsFromEnvelopes } from '../src/source.js'
import { at, eid, makeEnvelope, memoryWebWriter } from './helpers.js'

/**
 * Making the files of photos and recordings can take minutes, in which the trip
 * goes on. A publish that made one reads the trip again and builds once more
 * with the files it has.
 */

const TRIP = 'test-rebuilt-trip'

const event = (n: number, type: Envelope['type'], tripId: string | null = TRIP) =>
  makeEnvelope({
    eventId: eid(n), type, tripId, text: `event ${n}`, createdAt: at(n),
    meta: ['photo', 'audio', 'video'].includes(type) ? { s3Key: `assets/${eid(n)}/attachment` } : {},
  })

/**
 * A store that finds the files it made before, as the live-publisher's does.
 * `meanwhile` runs while it makes one.
 */
function keepingStore(meanwhile: () => void = () => {}): AssetStore & { made: string[] } {
  const made: string[] = []
  const make = (id: string, onMade?: () => void) => {
    if (made.includes(id)) return
    made.push(id)
    meanwhile()
    onMade?.()
  }
  const jpegs = (id: string) => ({ src: `assets/${id}.jpg`, thumb: `assets/${id}.thumb.jpg`, w: 10, h: 10 })
  return {
    made,
    async publishPhoto(_pageDir, id, _s3Key, onMade) {
      make(id, onMade)
      return jpegs(id)
    },
    async publishMedia(_pageDir, id, _s3Key, kind, onMade): Promise<PublishedMediaFiles> {
      make(id, onMade)
      return kind === 'audio'
        ? { media: { kind, src: `assets/${id}.m4a`, durationSec: 3 }, poster: null }
        : { media: { kind, src: `assets/${id}.mp4`, durationSec: 3, w: 10, h: 10 }, poster: jpegs(id) }
    },
  }
}

/**
 * Publishes the page of these events, and says what is on it and how often
 * they were read. The reads named in `fallbackReads` come from the fallback.
 */
async function publish(events: Envelope[], assets: AssetStore, fallbackReads: number[] = []) {
  const writer = memoryWebWriter()
  const common = { loadZones: async () => [], assets, writer }
  let reads = 0
  const read = () => {
    reads += 1
    return fallbackReads.includes(reads) ? { fromFallback: true } : {}
  }
  if (events[0]!.tripId === null) {
    const loadStrays = async () => ({ strays: strayEventsFromEnvelopes(events), ...read() })
    const result = await publishAtlasStrays({ ...common, strays: { loadStrays } })
    const { strays } = atlasSchema.parse(writer.files.get('atlas/data.json'))
    return { reads, ids: strays.map((stray) => stray.eventId), result }
  }
  const load = async () => ({ ...buildSnapshotFromEnvelopes(TRIP, events), ...read() })
  const result = await publishTrip(TRIP, { ...common, source: { load } })
  const page = dataJsonSchema.parse(writer.files.get(`trips/${TRIP}/data.json`))
  return { reads, ids: page.events.map((shown) => shown.id), result }
}

describe.each([
  ['a trip page', TRIP],
  ['the homepage strays', null],
])('a publish of %s', (_, tripId) => {
  it.each(['photo', 'audio', 'video'] as const)(
    'has the note written while the file of a new %s was made',
    async (type) => {
      const events = [event(1, 'note', tripId), event(2, type, tripId)]
      const store = keepingStore(() => events.push(event(3, 'note', tripId)))
      const { reads, ids } = await publish(events, store)
      expect(ids).toEqual([eid(1), eid(2), eid(3)])
      expect(reads).toBe(2)
      expect(store.made).toEqual([eid(2)])
    },
  )

  it('reads the events once when it finds every file', async () => {
    const events = [event(1, 'photo', tripId), event(2, 'audio', tripId), event(3, 'video', tripId)]
    const store = keepingStore()
    expect((await publish(events, store)).reads).toBe(2)
    expect((await publish(events, store)).reads).toBe(1)
  })

  it.each([
    ['the graph answers only the first', [2], true],
    ['the graph answers only the second', [1], false],
  ])('says of two reads what the second one was: %s', async (_, fallbackReads, fromFallback) => {
    const events = [event(1, 'photo', tripId)]
    const { reads, result } = await publish(events, keepingStore(), fallbackReads)
    expect(reads).toBe(2)
    expect(result).toMatchObject({ fromFallback })
  })

  it('ends after five builds although a photo arrives during each', async () => {
    const events = [event(1, 'photo', tripId)]
    const store = keepingStore(() => events.push(event(events.length + 1, 'photo', tripId)))
    const { reads, ids } = await publish(events, store)
    expect(reads).toBe(5)
    // the sixth came during the fifth build, and the next publish has it
    expect(ids).toEqual([1, 2, 3, 4, 5].map(eid))
    expect(events).toHaveLength(6)
  })
})
