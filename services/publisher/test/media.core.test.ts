import { describe, expect, it } from 'vitest'
import { createLogger, createMemoryRevisionStore, type Envelope } from '@wos/shared'
import type { AssetStore, PublishedMediaFiles } from '../src/assets.js'
import { dataKeyFor, publishTrip, type PublishPorts } from '../src/core.js'
import { dataJsonSchema, type PublishedEvent } from '../src/schema.js'
import { buildSnapshotFromEnvelopes } from '../src/source.js'
import { at, eid, makeEnvelope, memoryWebWriter, type MemoryWebWriter } from './helpers.js'

/**
 * Voice notes on a trip page (PRD §9.2): an audio event with a file gets the
 * cleaned copy as `media`, and every voice note keeps the app's transcript.
 */
const TRIP = 'test-voice-notes'
const RAIN = eid(5)

const seed = (): Envelope[] => [
  makeEnvelope({ eventId: eid(1), type: 'trip_start', tripId: TRIP, text: 'Maine', createdAt: at(0) }),
  makeEnvelope({ eventId: eid(2), type: 'location', tripId: TRIP, createdAt: at(60), meta: { lat: 44.31, lon: -68.2 } }),
  makeEnvelope({ eventId: eid(3), type: 'note', tripId: TRIP, text: 'a note', createdAt: at(70), meta: { transcript: 'not a voice note' } }),
  makeEnvelope({ eventId: eid(4), type: 'photo', tripId: TRIP, text: 'gull', createdAt: at(80), meta: { s3Key: 'assets/p.jpg' } }),
  makeEnvelope({
    eventId: RAIN, type: 'audio', tripId: TRIP, text: 'Sound of rain', createdAt: at(90),
    meta: { s3Key: 'assets/rain.m4a', mime: 'audio/mp4', transcript: 'rain on the tent' },
  }),
  makeEnvelope({ eventId: eid(6), type: 'audio', tripId: TRIP, createdAt: at(100), meta: { transcript: 'no file' } }),
]

const cleaned = (id: string): PublishedMediaFiles => ({
  media: { kind: 'audio', src: `assets/${id}.m4a`, durationSec: 3.1 },
  poster: null,
})

/** A store that records each media call and writes the file it reports. */
const storeFor = (writer: MemoryWebWriter, calls: string[][]): AssetStore => ({
  async publishPhoto(_pageDir, id) {
    return { src: `assets/${id}.jpg`, thumb: `assets/${id}.thumb.jpg`, w: 10, h: 10 }
  },
  async publishMedia(pageDir, id, s3Key, kind) {
    calls.push([pageDir, id, s3Key, kind])
    writer.files.set(`${pageDir}/assets/${id}.m4a`, 'audio')
    return cleaned(id)
  },
})

const portsFor = (writer: MemoryWebWriter, assets: AssetStore, over: Partial<PublishPorts> = {}): PublishPorts => ({
  source: { load: async () => buildSnapshotFromEnvelopes(TRIP, seed()) },
  loadZones: async () => [],
  assets,
  writer,
  ...over,
})

const eventsOf = (writer: MemoryWebWriter): Map<string, PublishedEvent> =>
  new Map(dataJsonSchema.parse(writer.files.get(dataKeyFor(TRIP))).events.map((event) => [event.id, event]))

describe('voice notes on a trip page (PRD §9.2)', () => {
  it('a voice note publishes its cleaned file beside its caption and transcript', async () => {
    const writer = memoryWebWriter()
    const calls: string[][] = []
    await publishTrip(TRIP, portsFor(writer, storeFor(writer, calls)))

    expect(calls).toEqual([[`trips/${TRIP}`, RAIN, 'assets/rain.m4a', 'audio']])
    expect(eventsOf(writer).get(RAIN)).toMatchObject({
      type: 'audio',
      text: 'Sound of rain',
      asset: null,
      media: { kind: 'audio', src: `assets/${RAIN}.m4a`, durationSec: 3.1 },
      transcript: 'rain on the tent',
    })
  })

  it('a voice note without a file keeps its transcript; other types get neither key', async () => {
    const writer = memoryWebWriter()
    await publishTrip(TRIP, portsFor(writer, storeFor(writer, [])))
    const events = eventsOf(writer)

    expect(events.get(eid(6))).not.toHaveProperty('media')
    expect(events.get(eid(6))).toMatchObject({ transcript: 'no file' })
    for (const id of [eid(1), eid(3), eid(4)]) {
      expect(events.get(id)).not.toHaveProperty('media')
      expect(events.get(id)).not.toHaveProperty('transcript')
    }
  })

  it('a file that cannot be published leaves the voice note as text', async () => {
    const failing = memoryWebWriter()
    await publishTrip(TRIP, portsFor(failing, { ...storeFor(failing, []), publishMedia: async () => null }))
    const photoOnly = memoryWebWriter()
    await publishTrip(TRIP, portsFor(photoOnly, { publishPhoto: storeFor(photoOnly, []).publishPhoto }))

    for (const writer of [failing, photoOnly]) {
      const rain = eventsOf(writer).get(RAIN)
      expect(rain).not.toHaveProperty('media')
      expect(rain).toMatchObject({ text: 'Sound of rain', transcript: 'rain on the tent' })
    }
  })

  it('cleans each voice note once, however often the page is rebuilt', async () => {
    const writer = memoryWebWriter()
    const revisions = createMemoryRevisionStore()
    const calls: string[][] = []
    const store = storeFor(writer, calls)
    await publishTrip(
      TRIP,
      portsFor(
        writer,
        {
          ...store,
          async publishMedia(...args) {
            // an edit lands while the file is cleaned, so the page is built again
            await revisions.record(
              makeEnvelope({
                eventId: eid(803), type: 'event_edit', tripId: TRIP, text: 'edited', createdAt: at(1000),
                meta: { targetEventId: eid(3) },
              }),
            )
            return store.publishMedia!(...args)
          },
        },
        { loadRevisions: (tripId) => revisions.list(tripId) },
      ),
    )

    expect(calls).toHaveLength(1)
    expect(eventsOf(writer).get(eid(3))!.text).toBe('edited')
    expect(eventsOf(writer).get(RAIN)!.media).toEqual(cleaned(RAIN).media)
  })

  it('deleting a voice note removes its file', async () => {
    const writer = memoryWebWriter()
    const revisions = createMemoryRevisionStore()
    const ports = portsFor(writer, storeFor(writer, []), { loadRevisions: (tripId) => revisions.list(tripId) })
    await publishTrip(TRIP, ports)
    expect(writer.files.has(`trips/${TRIP}/assets/${RAIN}.m4a`)).toBe(true)

    await revisions.record(
      makeEnvelope({
        eventId: eid(905), type: 'event_delete', tripId: TRIP, createdAt: at(1000),
        meta: { targetEventId: RAIN },
      }),
    )
    await publishTrip(TRIP, ports)

    expect(eventsOf(writer).has(RAIN)).toBe(false)
    expect([...writer.files.keys()].filter((key) => key.includes(RAIN))).toEqual([])
  })

  it('counts the published files in the result and the log line', async () => {
    const writer = memoryWebWriter()
    const lines: Record<string, unknown>[] = []
    const log = createLogger('publisher', (line) => lines.push(JSON.parse(line) as Record<string, unknown>))
    const result = await publishTrip(TRIP, portsFor(writer, storeFor(writer, []), { log }))

    expect(result).toMatchObject({ assetsPublished: 1, mediaPublished: 1 })
    expect(lines.find((line) => line.msg === 'published')).toMatchObject({ assetsPublished: 1, mediaPublished: 1 })
  })
})
