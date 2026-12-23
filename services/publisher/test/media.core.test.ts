import { describe, expect, it } from 'vitest'
import { createLogger, createMemoryRevisionStore, type Envelope } from '@wos/shared'
import type { AssetStore, PublishedMediaFiles } from '../src/assets.js'
import { dataKeyFor, liveKeyFor, publishTrip, type PublishPorts } from '../src/core.js'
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

/**
 * Videos on a trip page (PRD §9.2): a video with a file gets the cleaned copy
 * as `media` and its cover art, re-encoded like a photo, as `asset`.
 */
const VIDEO_TRIP = 'test-videos'
const FERRY = eid(21)
const NO_COVER = eid(22)
const HEVC = eid(23)
const NO_FILE = eid(24)

const video = (id: string, text: string, sec: number, s3Key?: string): Envelope =>
  makeEnvelope({
    eventId: id, type: 'video', tripId: VIDEO_TRIP, text, createdAt: at(sec),
    meta: s3Key ? { s3Key, mime: 'video/mp4' } : {},
  })

const videoSeed = (): Envelope[] => [
  makeEnvelope({ eventId: eid(20), type: 'trip_start', tripId: VIDEO_TRIP, text: 'Bay', createdAt: at(0) }),
  makeEnvelope({ eventId: eid(25), type: 'location', tripId: VIDEO_TRIP, createdAt: at(5), meta: { lat: 37.7955, lon: -122.3937 } }),
  video(FERRY, 'Ferry leaving', 10, 'assets/ferry.mp4'),
  video(NO_COVER, 'Fog horn', 20, 'assets/fog.mp4'),
  video(HEVC, 'Shot in HEVC', 30, 'assets/hevc.mov'),
  video(NO_FILE, 'No file', 40),
]

const videoMedia = (id: string) => ({ kind: 'video' as const, src: `assets/${id}.mp4`, durationSec: 42.5, w: 1280, h: 720 })
const posterOf = (id: string) => ({ src: `assets/${id}.jpg`, thumb: `assets/${id}.thumb.jpg`, w: 1280, h: 720 })

/** A store that cleans every video but the HEVC one, and writes the files it reports. */
const videoStore = (writer: MemoryWebWriter, calls: string[][]): AssetStore => ({
  publishPhoto: async () => null,
  async publishMedia(pageDir, id, s3Key, kind) {
    calls.push([pageDir, id, s3Key, kind])
    if (id === HEVC) return null
    const poster = id === FERRY ? posterOf(id) : null
    writer.files.set(`${pageDir}/assets/${id}.mp4`, 'video')
    if (poster) {
      writer.files.set(`${pageDir}/${poster.src}`, 'jpeg')
      writer.files.set(`${pageDir}/${poster.thumb}`, 'jpeg')
    }
    return { media: videoMedia(id), poster }
  },
})

const videoPorts = (writer: MemoryWebWriter, assets: AssetStore, over: Partial<PublishPorts> = {}): PublishPorts => ({
  source: { load: async () => buildSnapshotFromEnvelopes(VIDEO_TRIP, videoSeed()) },
  loadZones: async () => [],
  assets,
  writer,
  ...over,
})

const videoEvents = (writer: MemoryWebWriter): Map<string, PublishedEvent> =>
  new Map(dataJsonSchema.parse(writer.files.get(dataKeyFor(VIDEO_TRIP))).events.map((event) => [event.id, event]))

describe('videos on a trip page (PRD §9.2)', () => {
  it('a video publishes its cleaned file as media and its cover art as the poster', async () => {
    const writer = memoryWebWriter()
    const calls: string[][] = []
    await publishTrip(VIDEO_TRIP, videoPorts(writer, videoStore(writer, calls)))
    const events = videoEvents(writer)

    expect(events.get(FERRY)).toEqual({
      id: FERRY,
      type: 'video',
      t: at(10),
      text: 'Ferry leaving',
      coords: [-122.3937, 37.7955],
      coordsFrom: 'route',
      asset: posterOf(FERRY),
      replyTo: null,
      media: videoMedia(FERRY),
    })
    // without cover art there is no poster
    expect(events.get(NO_COVER)).toMatchObject({ asset: null, media: videoMedia(NO_COVER) })
    expect(calls).toContainEqual([`trips/${VIDEO_TRIP}`, FERRY, 'assets/ferry.mp4', 'video'])
  })

  it('a refused video and one without a file stay on the page as text, and a missing file is logged', async () => {
    const writer = memoryWebWriter()
    const calls: string[][] = []
    const lines: Record<string, unknown>[] = []
    const log = createLogger('publisher', (line) => lines.push(JSON.parse(line) as Record<string, unknown>))
    await publishTrip(VIDEO_TRIP, videoPorts(writer, videoStore(writer, calls), { log }))
    const events = videoEvents(writer)

    for (const [id, text] of [[HEVC, 'Shot in HEVC'], [NO_FILE, 'No file']] as const) {
      expect(events.get(id)).toMatchObject({ type: 'video', text, asset: null })
      expect(events.get(id)).not.toHaveProperty('media')
    }
    // the store logs why it refused a file; the publisher logs a video that has none
    expect(calls.map(([, id]) => id)).not.toContain(NO_FILE)
    expect(lines.filter((line) => line.level === 'warn')).toEqual([
      expect.objectContaining({
        msg: 'media publish failed — event publishes without its file',
        pageDir: `trips/${VIDEO_TRIP}`,
        eventId: NO_FILE,
        kind: 'video',
        err: 'the event has no file',
      }),
    ])
  })

  it('deleting a video removes its file and its poster', async () => {
    const writer = memoryWebWriter()
    const revisions = createMemoryRevisionStore()
    const ports = videoPorts(writer, videoStore(writer, []), { loadRevisions: (tripId) => revisions.list(tripId) })
    await publishTrip(VIDEO_TRIP, ports)
    expect([...writer.files.keys()].filter((key) => key.includes(FERRY)).sort()).toEqual([
      `trips/${VIDEO_TRIP}/assets/${FERRY}.jpg`,
      `trips/${VIDEO_TRIP}/assets/${FERRY}.mp4`,
      `trips/${VIDEO_TRIP}/assets/${FERRY}.thumb.jpg`,
    ])

    await revisions.record(
      makeEnvelope({
        eventId: eid(921), type: 'event_delete', tripId: VIDEO_TRIP, createdAt: at(1000),
        meta: { targetEventId: FERRY },
      }),
    )
    await publishTrip(VIDEO_TRIP, ports)

    expect(videoEvents(writer).has(FERRY)).toBe(false)
    expect([...writer.files.keys()].filter((key) => key.includes(FERRY))).toEqual([])
  })

  it('a video moved while its file is copied publishes at its new time and place, copied once', async () => {
    const writer = memoryWebWriter()
    const revisions = createMemoryRevisionStore()
    const calls: string[][] = []
    const store = videoStore(writer, calls)
    const pier = { lat: 37.8087, lon: -122.4098 }
    const move = makeEnvelope({
      eventId: eid(721), type: 'event_edit', tripId: VIDEO_TRIP, text: null, createdAt: at(1000),
      meta: { targetEventId: FERRY, newCreatedAt: at(50), place: pier },
    })
    // the graph before the graph-writer has moved the clip, then after
    let graph = buildSnapshotFromEnvelopes(VIDEO_TRIP, videoSeed())
    let loads = 0
    const assets: AssetStore = {
      ...store,
      async publishMedia(pageDir, id, s3Key, kind) {
        if (id === FERRY && loads === 1) {
          await revisions.record(move)
          graph = buildSnapshotFromEnvelopes(VIDEO_TRIP, [...videoSeed(), move])
        }
        return store.publishMedia!(pageDir, id, s3Key, kind)
      },
    }
    await publishTrip(
      VIDEO_TRIP,
      videoPorts(writer, assets, {
        source: {
          load: async () => {
            loads += 1
            return graph
          },
        },
        loadRevisions: (tripId) => revisions.list(tripId),
      }),
    )

    expect(loads).toBe(2)
    expect(calls.filter(([, id]) => id === FERRY)).toHaveLength(1)
    const page = dataJsonSchema.parse(writer.files.get(dataKeyFor(VIDEO_TRIP)))
    expect(page.events.at(-1)).toEqual({
      id: FERRY,
      type: 'video',
      t: at(50),
      text: 'Ferry leaving',
      coords: [pier.lon, pier.lat],
      asset: posterOf(FERRY),
      replyTo: null,
      media: videoMedia(FERRY),
    })
    // the place joins the route, and the clip is now the latest event
    expect(page.route.coordinates.at(-1)).toEqual([pier.lon, pier.lat])
    expect(writer.files.get(liveKeyFor(VIDEO_TRIP))).toMatchObject({
      headEventId: FERRY,
      lastEventAt: at(50),
    })
  })

  it('counts videos with their file, and posters as assets', async () => {
    const writer = memoryWebWriter()
    const result = await publishTrip(VIDEO_TRIP, videoPorts(writer, videoStore(writer, [])))
    expect(result).toMatchObject({ assetsPublished: 1, mediaPublished: 2 })
  })
})
