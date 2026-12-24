import { describe, expect, it } from 'vitest'
import {
  createLogger,
  createMemoryRevisionStore,
  tripStartStored,
  withheldReason,
  type Envelope,
  type GraphClient,
  type TripVisibilityState,
  type WithheldReason,
} from '@wos/shared'
import { atlasSchema, type AtlasTrip, type PublishedAsset } from '../src/schema.js'
import {
  createArchiveStraySource,
  createArchiveTripLister,
  createFallbackStraySource,
  createGraphStraySource,
  createGraphTripLister,
  strayEventsFromEnvelopes,
  type ArchiveReader,
  type StrayEvent,
} from '../src/source.js'
import {
  ATLAS_ASSET_DIR,
  ATLAS_CACHE,
  ATLAS_KEY,
  publishAtlasStrays,
  rebuildAtlas,
  upsertAtlasTrip,
  type AtlasStrayPorts,
} from '../src/atlas.js'
import { TRIPS_INDEX_CACHE, TRIPS_INDEX_KEY } from '../src/tripsIndex.js'
import { at, eid, makeEnvelope, memoryWebWriter } from './helpers.js'

const strayNote = (n: number, over: Partial<Envelope> = {}): Envelope =>
  makeEnvelope({
    eventId: eid(n),
    type: 'note',
    tripId: null,
    text: `stray ${n}`,
    createdAt: at(n * 60),
    ...over,
  })

const memoryReader = (envelopes: Envelope[]): ArchiveReader => ({
  async *listEventKeys() {
    for (const env of envelopes) yield `events/2026/07/02/${env.eventId}/event.json`
  },
  async get(key) {
    const id = key.split('/')[4]
    return JSON.stringify(envelopes.find((env) => env.eventId === id)!)
  },
})

describe('stray sources (untripped events, PUBLISHED_EVENT_TYPES only)', () => {
  it('strayEventsFromEnvelopes keeps only untripped whitelisted events, in time order', () => {
    const rows = strayEventsFromEnvelopes([
      strayNote(2),
      strayNote(1, { meta: { lat: 37.7833, lon: -122.4021 } }),
      makeEnvelope({ eventId: eid(3), type: 'note', tripId: 'test-trip-1', createdAt: at(10) }),
      makeEnvelope({ eventId: eid(4), type: 'llm_exchange', tripId: null, text: 'private', createdAt: at(20) }),
      makeEnvelope({ eventId: eid(5), type: 'location_stream', tripId: null, createdAt: at(30), meta: { lat: 1, lon: 2 } }),
      makeEnvelope({ eventId: eid(6), type: 'photo', tripId: null, createdAt: at(40), meta: { s3Key: 'assets/x.jpg' } }),
    ])
    expect(rows.map((r) => r.id)).toEqual([eid(6), eid(1), eid(2)])
    expect(rows[1]).toMatchObject({ lat: 37.7833, lon: -122.4021, text: 'stray 1' })
    expect(rows[2]).toMatchObject({ lat: null, lon: null })
    expect(rows[0]).toMatchObject({ type: 'photo', s3Key: 'assets/x.jpg' })
  })

  it('drops synthetic (smoke) strays but keeps normal untripped notes', () => {
    // The post-deploy smoke produces `{tripId:null, type:'note', meta:{smoke:true}}`
    // — a published type with no trip, so it would otherwise surface on the
    // public atlas. The archive path filters it out by meta.smoke.
    const rows = strayEventsFromEnvelopes([
      strayNote(1),
      strayNote(2, { meta: { smoke: true } }),
      strayNote(3, { meta: { smoke: false } }),
    ])
    expect(rows.map((r) => r.id)).toEqual([eid(1), eid(3)])
  })

  it('the archive source scans events/**/event.json for tripId===null', async () => {
    const source = createArchiveStraySource(
      memoryReader([strayNote(1), makeEnvelope({ eventId: eid(2), type: 'note', tripId: 'test-t' })]),
    )
    const { strays } = await source.loadStrays()
    expect(strays.map((r) => r.id)).toEqual([eid(1)])
  })

  it('the graph source reads standalone Event nodes (no incoming INCLUDES)', async () => {
    const queries: { cypher: string; params: unknown }[] = []
    const graph: GraphClient = {
      read: async (cypher, params) => {
        queries.push({ cypher, params })
        return [
          {
            id: eid(1),
            type: 'note',
            createdAt: at(60),
            seq: 'a1',
            text: 'stray 1',
            lat: 37.7833,
            lon: -122.4021,
            s3Key: null,
          },
        ]
      },
      transaction: async () => {
        throw new Error('read-only')
      },
      close: async () => {},
    }
    const { strays } = await createGraphStraySource(graph).loadStrays()
    expect(strays).toEqual([
      { id: eid(1), type: 'note', t: at(60), seq: 'a1', text: 'stray 1', lat: 37.7833, lon: -122.4021, s3Key: null },
    ])
    expect(queries[0]!.cypher).toContain('INCLUDES')
    // Synthetic (smoke) nodes are excluded in the query itself so they never
    // reach the public atlas via the graph primary path.
    expect(queries[0]!.cypher).toContain('NOT e:Synthetic')
    expect(queries[0]!.params).toMatchObject({ types: expect.arrayContaining(['note', 'photo']) })
    expect((queries[0]!.params as { types: string[] }).types).not.toContain('llm_exchange')
  })

  it('both sources name the question a stray reply answers, so a delete of the question takes it along', async () => {
    const reply = { id: eid(9), type: 'bot_reply', createdAt: at(90), text: 'On the pier.', lat: null, lon: null, s3Key: null }
    let cypher = ''
    const graph: GraphClient = {
      read: async (query) => {
        cypher = query
        return [{ ...reply, replyTo: eid(8) }]
      },
      transaction: async () => {
        throw new Error('read-only')
      },
      close: async () => {},
    }
    const [fromGraph] = (await createGraphStraySource(graph).loadStrays()).strays
    expect(cypher).toContain('REPLIES_TO')
    expect(fromGraph).toMatchObject({ id: eid(9), replyTo: eid(8) })

    const [fromArchive] = strayEventsFromEnvelopes([
      makeEnvelope({ eventId: eid(9), type: 'bot_reply', tripId: null, text: 'On the pier.', createdAt: at(90), meta: { replyTo: eid(8) } }),
    ])
    expect(fromArchive).toMatchObject({ id: eid(9), replyTo: eid(8) })
  })

  it('both sources keep untripped videos now that video is a published type', async () => {
    const rows = strayEventsFromEnvelopes([
      makeEnvelope({
        eventId: eid(7), type: 'video', tripId: null, text: 'Ferry leaving', createdAt: at(60), seq: 'a7',
        meta: { s3Key: 'assets/ferry.mp4', lat: 37.7955, lon: -122.3937 },
      }),
    ])
    expect(rows).toEqual([
      { id: eid(7), type: 'video', t: at(60), seq: 'a7', text: 'Ferry leaving', lat: 37.7955, lon: -122.3937, s3Key: 'assets/ferry.mp4' },
    ])

    let params: unknown
    const graph: GraphClient = {
      read: async (_cypher, p) => {
        params = p
        return []
      },
      transaction: async () => {
        throw new Error('read-only')
      },
      close: async () => {},
    }
    await createGraphStraySource(graph).loadStrays()
    expect((params as { types: string[] }).types).toContain('video')
  })

  it('falls back to the archive when the graph fails, and says so', async () => {
    const broken = { loadStrays: async (): Promise<never> => { throw new Error('graph down') } }
    const archive = createArchiveStraySource(memoryReader([strayNote(1)]))
    const loaded = await createFallbackStraySource(broken, archive).loadStrays()
    expect(loaded.strays.map((r) => r.id)).toEqual([eid(1)])
    expect(loaded.fromFallback).toBe(true)

    const { fromFallback } = await publishAtlasStrays(
      strayPorts([], { strays: createFallbackStraySource(broken, archive) }),
    )
    expect(fromFallback).toBe(true)
  })

  it('says nothing of a fallback when the graph answered, or when the archive is the only source', async () => {
    const graph = { loadStrays: async () => ({ strays: strayEventsFromEnvelopes([strayNote(1)]) }) }
    const archive = createArchiveStraySource(memoryReader([strayNote(1)]))
    for (const strays of [createFallbackStraySource(graph, archive), archive]) {
      expect(await strays.loadStrays()).not.toHaveProperty('fromFallback')
      expect(await publishAtlasStrays(strayPorts([], { strays }))).toEqual({
        strays: 1,
        changed: true,
        fromFallback: false,
      })
    }
  })

  it('trip listers: graph returns tripIds; archive derives distinct non-null ids', async () => {
    const graph: GraphClient = {
      read: async () => [{ tripId: 'test-a' }, { tripId: 'test-b' }],
      transaction: async () => {
        throw new Error('read-only')
      },
      close: async () => {},
    }
    expect(await createGraphTripLister(graph).listTripIds()).toEqual(['test-a', 'test-b'])
    const archive = createArchiveTripLister(
      memoryReader([
        strayNote(1),
        makeEnvelope({ eventId: eid(2), type: 'note', tripId: 'test-a' }),
        makeEnvelope({ eventId: eid(3), type: 'note', tripId: 'test-a' }),
      ]),
    )
    expect(await archive.listTripIds()).toEqual(['test-a'])
  })

  it('the archive lister leaves out a trip with a trip_delete', async () => {
    const archive = createArchiveTripLister(
      memoryReader([
        makeEnvelope({ eventId: eid(2), type: 'note', tripId: 'test-a' }),
        makeEnvelope({ eventId: eid(3), type: 'note', tripId: 'test-gone' }),
        makeEnvelope({ eventId: eid(4), type: 'trip_delete', tripId: 'test-gone' }),
        makeEnvelope({ eventId: eid(5), type: 'note', tripId: 'test-gone' }),
      ]),
    )
    expect(await archive.listTripIds()).toEqual(['test-a'])
  })
})

// ---------------------------------------------------------------------------
// publishAtlasStrays — the untripped half of atlas/data.json.
// ---------------------------------------------------------------------------

const zone = {
  id: 'f2b7c1e2-0000-4000-8000-000000000001',
  name: 'home',
  center: { lat: 37.785, lon: -122.4 },
  radiusM: 150,
  kind: 'home' as const,
}

function strayPorts(
  envelopes: Envelope[],
  over: Partial<Omit<AtlasStrayPorts, 'writer'>> = {},
): AtlasStrayPorts & { writer: ReturnType<typeof memoryWebWriter>; assetCalls: string[][] } {
  const writer = memoryWebWriter()
  const assetCalls: string[][] = []
  return {
    strays: createArchiveStraySource(memoryReader(envelopes)),
    loadZones: async () => [],
    assets: {
      async publishPhoto(dir, eventId, s3Key): Promise<PublishedAsset> {
        assetCalls.push([dir, eventId, s3Key])
        return { src: `assets/${eventId}.jpg`, thumb: `assets/${eventId}.thumb.jpg`, w: 1600, h: 1067 }
      },
    },
    writer,
    assetCalls,
    ...over,
  }
}

describe('publishAtlasStrays (PRD §9.7)', () => {
  it('writes scrubbed strays to atlas/data.json with the 30 s cache class', async () => {
    const ports = strayPorts([
      strayNote(1, { meta: { lat: 37.7833, lon: -122.4021 } }),
      strayNote(2), // location-less — still included
    ])
    const result = await publishAtlasStrays(ports)
    expect(result).toMatchObject({ strays: 2, changed: true })

    const put = ports.writer.puts.find((p) => p.key === ATLAS_KEY)
    expect(put!.cacheControl).toBe(ATLAS_CACHE)
    const atlas = atlasSchema.parse(ports.writer.files.get(ATLAS_KEY))
    expect(atlas.strays.map((s) => s.eventId)).toEqual([eid(1), eid(2)])
    expect(atlas.strays[0]!.coords).toEqual([-122.4021, 37.7833])
    expect(atlas.strays[1]!.coords).toBeNull()
  })

  it('zone-scrubs every stray coordinate (drop → null, content survives)', async () => {
    const ports = strayPorts([strayNote(1, { meta: { lat: 37.785, lon: -122.4 } })], {
      loadZones: async () => [zone],
    })
    await publishAtlasStrays(ports)
    const atlas = atlasSchema.parse(ports.writer.files.get(ATLAS_KEY))
    expect(atlas.strays[0]!.coords).toBeNull()
    expect(atlas.strays[0]!.text).toBe('stray 1')
    expect(JSON.stringify(atlas)).not.toContain('37.785')
  })

  it('publishes stray photos under atlas/assets/ and records the paths', async () => {
    const ports = strayPorts([
      makeEnvelope({
        eventId: eid(7),
        type: 'photo',
        tripId: null,
        createdAt: at(60),
        meta: { s3Key: 'assets/orig.jpg' },
      }),
    ])
    await publishAtlasStrays(ports)
    expect(ports.assetCalls).toEqual([[ATLAS_ASSET_DIR, eid(7), 'assets/orig.jpg']])
    const atlas = atlasSchema.parse(ports.writer.files.get(ATLAS_KEY))
    expect(atlas.strays[0]!.asset).toBe(`assets/${eid(7)}.jpg`)
    expect(atlas.strays[0]!.thumb).toBe(`assets/${eid(7)}.thumb.jpg`)
  })

  it('publishes stray voice notes under atlas/assets/ with their file', async () => {
    const calls: string[][] = []
    const ports = strayPorts(
      [
        makeEnvelope({
          eventId: eid(7), type: 'audio', tripId: null, text: 'Sound of rain', createdAt: at(60),
          meta: { s3Key: 'assets/rain.m4a', transcript: 'rain on the tent' },
        }),
        makeEnvelope({ eventId: eid(8), type: 'audio', tripId: null, createdAt: at(120), meta: { s3Key: 'assets/bad.m4a' } }),
      ],
      {
        assets: {
          publishPhoto: async () => null,
          async publishMedia(dir, eventId, s3Key, kind) {
            calls.push([dir, eventId, s3Key, kind])
            if (eventId !== eid(7)) return null // a file that cannot be cleaned
            return { media: { kind: 'audio', src: `assets/${eventId}.m4a`, durationSec: 3.1 }, poster: null }
          },
        },
      },
    )
    await publishAtlasStrays(ports)
    expect(calls).toEqual([
      [ATLAS_ASSET_DIR, eid(7), 'assets/rain.m4a', 'audio'],
      [ATLAS_ASSET_DIR, eid(8), 'assets/bad.m4a', 'audio'],
    ])
    const atlas = atlasSchema.parse(ports.writer.files.get(ATLAS_KEY))
    expect(atlas.strays[0]).toMatchObject({
      text: 'Sound of rain',
      asset: null,
      thumb: null,
      media: { kind: 'audio', src: `assets/${eid(7)}.m4a`, durationSec: 3.1 },
    })
    expect(atlas.strays[1]).not.toHaveProperty('media')
  })

  it('publishes stray videos under atlas/assets/ with their file and poster', async () => {
    const calls: string[][] = []
    const lines: Record<string, unknown>[] = []
    const video = (n: number, text: string, s3Key?: string) =>
      makeEnvelope({
        eventId: eid(n), type: 'video', tripId: null, text, createdAt: at(n * 60),
        meta: s3Key ? { s3Key } : {},
      })
    const ports = strayPorts(
      [
        video(7, 'Ferry leaving', 'assets/ferry.mp4'),
        video(8, 'No cover art', 'assets/fog.mp4'),
        video(9, 'Refused by the cleaner', 'assets/hevc.mov'),
        video(10, 'No file'),
      ],
      {
        log: createLogger('publisher', (line) => lines.push(JSON.parse(line) as Record<string, unknown>)),
        assets: {
          publishPhoto: async () => null,
          async publishMedia(dir, eventId, s3Key, kind) {
            calls.push([dir, eventId, s3Key, kind])
            if (eventId === eid(9)) return null
            return {
              media: { kind: 'video', src: `assets/${eventId}.mp4`, durationSec: 42.5, w: 1280, h: 720 },
              poster:
                eventId === eid(7)
                  ? { src: `assets/${eventId}.jpg`, thumb: `assets/${eventId}.thumb.jpg`, w: 1280, h: 720 }
                  : null,
            }
          },
        },
      },
    )
    await publishAtlasStrays(ports)

    expect(calls).toEqual([
      [ATLAS_ASSET_DIR, eid(7), 'assets/ferry.mp4', 'video'],
      [ATLAS_ASSET_DIR, eid(8), 'assets/fog.mp4', 'video'],
      [ATLAS_ASSET_DIR, eid(9), 'assets/hevc.mov', 'video'],
    ])
    const media = (id: string) => ({ kind: 'video', src: `assets/${id}.mp4`, durationSec: 42.5, w: 1280, h: 720 })
    const atlas = atlasSchema.parse(ports.writer.files.get(ATLAS_KEY))
    expect(atlas.strays.map(({ eventId, text, asset, thumb, media }) => ({ eventId, text, asset, thumb, media }))).toEqual([
      { eventId: eid(7), text: 'Ferry leaving', asset: `assets/${eid(7)}.jpg`, thumb: `assets/${eid(7)}.thumb.jpg`, media: media(eid(7)) },
      { eventId: eid(8), text: 'No cover art', asset: null, thumb: null, media: media(eid(8)) },
      { eventId: eid(9), text: 'Refused by the cleaner', asset: null, thumb: null, media: undefined },
      { eventId: eid(10), text: 'No file', asset: null, thumb: null, media: undefined },
    ])
    // the store logs why it refused a file; a video without one is logged here
    expect(lines).toEqual([
      expect.objectContaining({
        level: 'warn',
        msg: 'media publish failed — event publishes without its file',
        pageDir: ATLAS_ASSET_DIR,
        eventId: eid(10),
        kind: 'video',
        err: 'the event has no file',
      }),
      expect.objectContaining({ msg: 'atlas strays regenerated' }),
    ])
  })

  it('cleans each stray voice note once, however often the strays are rebuilt', async () => {
    const revisions = createMemoryRevisionStore()
    const calls: string[] = []
    const ports = strayPorts(
      [
        strayNote(1),
        makeEnvelope({ eventId: eid(7), type: 'audio', tripId: null, createdAt: at(120), meta: { s3Key: 'assets/rain.m4a' } }),
      ],
      {
        loadRevisions: (tripId) => revisions.list(tripId),
        assets: {
          publishPhoto: async () => null,
          async publishMedia(_dir, eventId) {
            calls.push(eventId)
            // an edit lands while the file is cleaned, so the strays are built again
            await revisions.record(
              makeEnvelope({
                eventId: eid(801), type: 'event_edit', tripId: null, text: 'edited', createdAt: at(1000),
                meta: { targetEventId: eid(1) },
              }),
            )
            return { media: { kind: 'audio', src: `assets/${eventId}.m4a`, durationSec: 3.1 }, poster: null }
          },
        },
      },
    )
    await publishAtlasStrays(ports)

    expect(calls).toEqual([eid(7)])
    const atlas = atlasSchema.parse(ports.writer.files.get(ATLAS_KEY))
    expect(atlas.strays.map((stray) => stray.text)).toEqual(['edited', null])
    expect(atlas.strays[1]!.media).toEqual({ kind: 'audio', src: `assets/${eid(7)}.m4a`, durationSec: 3.1 })
  })

  it('truncates stray text to the excerpt budget', async () => {
    const ports = strayPorts([strayNote(1, { text: 'y'.repeat(500) })])
    await publishAtlasStrays(ports)
    const atlas = atlasSchema.parse(ports.writer.files.get(ATLAS_KEY))
    expect(atlas.strays[0]!.text).toHaveLength(200)
  })

  it('a smoke stray never reaches the public atlas', async () => {
    const ports = strayPorts([
      strayNote(1, { meta: { lat: 37.7833, lon: -122.4021 } }),
      strayNote(2, { meta: { smoke: true } }), // post-deploy smoke leak — must not publish
    ])
    const result = await publishAtlasStrays(ports)
    expect(result.strays).toBe(1)
    const atlas = atlasSchema.parse(ports.writer.files.get(ATLAS_KEY))
    expect(atlas.strays.map((s) => s.eventId)).toEqual([eid(1)])
  })

  it('an empty strays set publishes a valid empty array — no throw', async () => {
    const ports = strayPorts([])
    const result = await publishAtlasStrays(ports)
    expect(result.strays).toBe(0)
    const atlas = atlasSchema.parse(ports.writer.files.get(ATLAS_KEY))
    expect(atlas.strays).toEqual([])
  })

  it('is idempotent: an unchanged regeneration writes nothing', async () => {
    const ports = strayPorts([strayNote(1)])
    await publishAtlasStrays(ports)
    const second = await publishAtlasStrays(ports)
    expect(second.changed).toBe(false)
    expect(ports.writer.puts.filter((p) => p.key === ATLAS_KEY)).toHaveLength(1)
  })

  describe("the bot's reply to a stray question", () => {
    const question = strayNote(1, { text: '@bot where am I?' })
    const replyTo = (id: string) =>
      makeEnvelope({
        eventId: eid(2), type: 'bot_reply', tripId: null, text: 'On the pier.', createdAt: at(70), meta: { replyTo: id },
      })
    const publishedStrays = async (ports: ReturnType<typeof strayPorts>) => {
      await publishAtlasStrays(ports)
      return atlasSchema.parse(ports.writer.files.get(ATLAS_KEY)).strays
    }

    it('names the question, and no other stray has the key', async () => {
      const strays = await publishedStrays(strayPorts([question, replyTo(eid(1)), strayNote(3)]))
      expect(strays.map((stray) => [stray.eventId, stray.replyTo])).toEqual([
        [eid(1), undefined],
        [eid(2), eid(1)],
        [eid(3), undefined],
      ])
      expect(strays.map((stray) => 'replyTo' in stray)).toEqual([false, true, false])
    })

    it('names it by the id the atlas lists, in whichever case the reply wrote it', async () => {
      const id = '7C1FACAC-6669-8141-8C85-F63BE14B15BB'
      const strays = await publishedStrays(strayPorts([{ ...question, eventId: id }, replyTo(id.toLowerCase())]))
      expect(strays[1]!.replyTo).toBe(id)
    })

    it.each<[string, Envelope[]]>([
      ['a trip', [{ ...question, tripId: 'test-trip-1' }]],
      ['a trip that is held', [
        makeEnvelope({ eventId: eid(5), type: 'trip_start', tripId: 'test-held', text: 'L', createdAt: at(0), meta: { publishWhileLive: false } }),
        { ...question, tripId: 'test-held' },
      ]],
      ['a type that is not published', [{ ...question, type: 'llm_exchange' }]],
      ['no source', []],
    ])('does not name a question of %s', async (_where, envelopes) => {
      const ports = strayPorts([...envelopes, replyTo(eid(1)), strayNote(3)])
      const strays = await publishedStrays(ports)
      expect(strays.map((stray) => stray.eventId)).toEqual([eid(2), eid(3)])
      expect(strays[0]).not.toHaveProperty('replyTo')
      expect(JSON.stringify(ports.writer.files.get(ATLAS_KEY))).not.toContain(eid(1))
    })

    it('leaves with a deleted question, and does not name one that only the source knows is gone', async () => {
      const revisions = createMemoryRevisionStore()
      const ports = strayPorts([question, replyTo(eid(1))], { loadRevisions: (tripId) => revisions.list(tripId) })
      expect(await publishedStrays(ports)).toHaveLength(2)
      await revisions.record(
        makeEnvelope({ eventId: eid(802), type: 'event_delete', tripId: null, createdAt: at(900), meta: { targetEventId: eid(1) } }),
      )
      expect(await publishedStrays(ports)).toEqual([])

      // the graph has dropped the question, and the ledger has no delete of it
      const reply: StrayEvent = {
        id: eid(2), type: 'bot_reply', t: at(70), seq: null, text: 'On the pier.', lat: null, lon: null, s3Key: null, replyTo: eid(1),
      }
      const strays = await publishedStrays(
        strayPorts([], { strays: { loadStrays: async () => ({ strays: [reply] }) } }),
      )
      expect(strays).toHaveLength(1)
      expect(strays[0]).not.toHaveProperty('replyTo')
    })

    it('is the only stray that names one, whatever the source gives the others', async () => {
      const [asked, answer] = strayEventsFromEnvelopes([question, replyTo(eid(1))])
      const note: StrayEvent = { ...asked!, id: eid(3), replyTo: eid(1) }
      const strays = await publishedStrays(
        strayPorts([], { strays: { loadStrays: async () => ({ strays: [asked!, answer!, note] }) } }),
      )
      expect(strays.filter((stray) => stray.replyTo !== undefined).map((stray) => stray.eventId)).toEqual([eid(2)])
    })

    it('keeps the name through a publish of a trip, and a second run writes nothing', async () => {
      const ports = strayPorts([question, replyTo(eid(1))])
      const strays = await publishedStrays(ports)
      expect((await publishAtlasStrays(ports)).changed).toBe(false)

      const trip: AtlasTrip = {
        id: 'test-trip-1', name: 'A · Jul 2026', status: 'live', startedAt: at(0), endedAt: null,
        bbox: null, route: null, counts: { events: 1, photos: 0 },
      }
      const { atlas } = upsertAtlasTrip(ports.writer.files.get(ATLAS_KEY), trip.id, trip, at(1000))
      expect(atlas.strays).toEqual(strays)
      expect(atlas.strays[1]!.replyTo).toBe(eid(1))
      expect(upsertAtlasTrip(atlas, trip.id, trip, at(2000)).changed).toBe(false)
    })
  })
})

// ---------------------------------------------------------------------------
// Creating the atlas from nothing — a live stray must never shadow already-
// published trips behind an empty trips half (pre-backfill deploy ordering).
// ---------------------------------------------------------------------------

describe('publishAtlasStrays creating atlas/data.json fresh seeds the trips half', () => {
  const indexEntries = [
    { id: 'test-b', name: 'B · Jun 2026', startedAt: at(-86_400), endedAt: null, status: 'live' },
    { id: 'test-a', name: 'A · May 2026', startedAt: at(-172_800), endedAt: at(-100_000), status: 'archived' },
  ]

  it('no atlas object yet → trips half populated from trips/index.json', async () => {
    const ports = strayPorts([strayNote(1)])
    // trips were published before the atlas existed; the backfill has not run
    await ports.writer.putJson(TRIPS_INDEX_KEY, { trips: indexEntries }, TRIPS_INDEX_CACHE)

    await publishAtlasStrays(ports)

    const atlas = atlasSchema.parse(ports.writer.files.get(ATLAS_KEY))
    expect(atlas.trips.map((t) => t.id)).toEqual(['test-b', 'test-a']) // newest first
    expect(atlas.trips.map((t) => t.name)).toEqual(['B · Jun 2026', 'A · May 2026'])
    expect(atlas.trips.map((t) => t.status)).toEqual(['live', 'archived'])
    // geometry is unknown at seed time — each trip's next publish self-heals
    expect(atlas.trips.every((t) => t.bbox === null && t.route === null)).toBe(true)
    expect(atlas.trips.every((t) => t.counts.events === 0 && t.counts.photos === 0)).toBe(true)
    expect(atlas.strays.map((s) => s.eventId)).toEqual([eid(1)])
  })

  it('an EXISTING atlas is never re-seeded — its trips half passes through untouched', async () => {
    const ports = strayPorts([strayNote(1)])
    await ports.writer.putJson(TRIPS_INDEX_KEY, { trips: indexEntries }, TRIPS_INDEX_CACHE)
    await ports.writer.putJson(
      ATLAS_KEY,
      { schema: 'atlas.v1', generatedAt: at(0), trips: [], strays: [] },
      ATLAS_CACHE,
    )

    await publishAtlasStrays(ports)

    const atlas = atlasSchema.parse(ports.writer.files.get(ATLAS_KEY))
    expect(atlas.trips).toEqual([]) // the index is NOT merged into a live atlas
    expect(atlas.strays.map((s) => s.eventId)).toEqual([eid(1)])
  })

  it('no atlas and no index → a genuinely empty trips half, salvaged rows survive', async () => {
    const ports = strayPorts([strayNote(1)])
    await publishAtlasStrays(ports)
    const atlas = atlasSchema.parse(ports.writer.files.get(ATLAS_KEY))
    expect(atlas.trips).toEqual([])

    // a corrupt index seeds what it can — never blocks the stray publish
    const ports2 = strayPorts([strayNote(1)])
    await ports2.writer.putJson(
      TRIPS_INDEX_KEY,
      { trips: [indexEntries[0], { junk: true }] },
      TRIPS_INDEX_CACHE,
    )
    await publishAtlasStrays(ports2)
    const atlas2 = atlasSchema.parse(ports2.writer.files.get(ATLAS_KEY))
    expect(atlas2.trips.map((t) => t.id)).toEqual(['test-b'])
  })
})

// ---------------------------------------------------------------------------
// rebuildAtlas — `just publish --atlas` backfill.
// ---------------------------------------------------------------------------

describe('rebuildAtlas (CLI backfill)', () => {
  const withheld: Record<string, WithheldReason> = { 'test-hidden': 'hidden', 'test-held': 'held' }
  const world = (more: Envelope[] = []) => {
    const envelopes = [
      makeEnvelope({ eventId: eid(10), type: 'trip_start', tripId: 'test-a', text: 'A · Jul 2026', createdAt: at(0) }),
      makeEnvelope({ eventId: eid(11), type: 'location_stream', tripId: 'test-a', createdAt: at(30), meta: { lat: 37.7833, lon: -122.4021 } }),
      makeEnvelope({ eventId: eid(12), type: 'note', tripId: 'test-a', text: 'inside', createdAt: at(40) }),
      makeEnvelope({ eventId: eid(13), type: 'trip_start', tripId: 'test-hidden', text: 'H · Jul 2026', createdAt: at(100) }),
      makeEnvelope({ eventId: eid(14), type: 'location_stream', tripId: 'test-empty', createdAt: at(50), meta: { lat: 1, lon: 2 } }),
      makeEnvelope({ eventId: eid(15), type: 'trip_start', tripId: 'test-held', text: 'L · Jul 2026', createdAt: at(200), meta: { publishWhileLive: false } }),
      makeEnvelope({ eventId: eid(16), type: 'note', tripId: 'test-held', text: 'held', createdAt: at(210) }),
      strayNote(1),
      ...more,
    ]
    const reader = memoryReader(envelopes)
    const writer = memoryWebWriter()
    return {
      writer,
      ports: {
        trips: createArchiveTripLister(reader),
        source: {
          load: async (tripId: string) => {
            const { buildSnapshotFromEnvelopes } = await import('../src/source.js')
            return buildSnapshotFromEnvelopes(tripId, envelopes)
          },
        },
        strays: createArchiveStraySource(reader),
        loadZones: async () => [],
        assets: { publishPhoto: async () => null },
        writer,
        withheldReason: async (tripId: string) => withheld[tripId] ?? null,
      },
    }
  }

  it('rebuilds every visible trip + all strays; hidden, held and empty trips are skipped', async () => {
    const { ports, writer } = world()
    const result = await rebuildAtlas(ports)
    expect(result).toEqual({ trips: 1, strays: 1 })
    const atlas = atlasSchema.parse(writer.files.get(ATLAS_KEY))
    expect(atlas.trips.map((t) => t.id)).toEqual(['test-a'])
    expect(atlas.strays.map((s) => s.eventId)).toEqual([eid(1)])
  })

  it('skips a deleted trip, with its tombstone in the ledger or without', async () => {
    const tripDelete = makeEnvelope({ eventId: eid(17), type: 'trip_delete', tripId: 'test-a', createdAt: at(60) })
    for (const tombstone of [true, false]) {
      const { ports, writer } = world([tripDelete])
      if (tombstone) {
        ports.withheldReason = async (tripId: string) =>
          tripId === 'test-a' ? 'deleted' : (withheld[tripId] ?? null)
      }
      const result = await rebuildAtlas(ports)
      expect(result).toEqual({ trips: 0, strays: 1 })
      expect(atlasSchema.parse(writer.files.get(ATLAS_KEY)).trips).toEqual([])
    }
  })

  it('a failing visibility read fails the rebuild — never silently all-visible', async () => {
    const { ports } = world()
    ports.withheldReason = async () => {
      throw new Error('ledger read throttled')
    }
    await expect(rebuildAtlas(ports)).rejects.toThrow('ledger read throttled')
  })

  describe('a trip whose trip_start is not stored', () => {
    const EARLY = 'test-early'
    const earlyNote = makeEnvelope({
      eventId: eid(18), type: 'note', tripId: EARLY, text: 'sent before the trip_start', createdAt: at(300),
    })
    /** A rebuild over the graph's trips, with the ledger row of the early one as given. */
    const rebuild = async (rowOf: () => TripVisibilityState | undefined, index?: unknown) => {
      const { ports, writer } = world([earlyNote])
      if (index) await writer.putJson(TRIPS_INDEX_KEY, index, TRIPS_INDEX_CACHE)
      const lines: Record<string, unknown>[] = []
      await rebuildAtlas({
        ...ports,
        withheldReason: async (tripId) =>
          tripId === EARLY ? withheldReason(rowOf()) : (withheld[tripId] ?? null),
        tripStarted: async (tripId) => tripId !== EARLY || tripStartStored(rowOf()),
        log: createLogger('test', (line) => lines.push(JSON.parse(line) as Record<string, unknown>)),
      })
      return {
        trips: atlasSchema.parse(writer.files.get(ATLAS_KEY)).trips.map((trip) => trip.id),
        aboutEarly: lines.filter((line) => line.tripId === EARLY).map((line) => line.msg),
      }
    }

    it.each([
      ['no row', undefined],
      ['a row of the graph-writer', {}],
    ])('is left out and logged, with %s in the ledger', async (_, row) => {
      expect(await rebuild(() => row)).toEqual({
        trips: ['test-a'],
        aboutEarly: ['atlas rebuild skipped a trip without a trip_start'],
      })
    })

    it('is listed once its trip_start is stored', async () => {
      expect(await rebuild(() => ({ startedAt: at(290) }))).toEqual({
        trips: [EARLY, 'test-a'],
        aboutEarly: [],
      })
    })

    it('is listed when it has been published', async () => {
      const index = {
        trips: [{ id: EARLY, name: EARLY, status: 'live', startedAt: at(300), endedAt: null }],
      }
      expect(await rebuild(() => undefined, index)).toEqual({ trips: [EARLY, 'test-a'], aboutEarly: [] })
    })

    it('stays out when the trip_start and its hold are stored between the two reads of the ledger', async () => {
      const rows = [undefined, { startedAt: at(290), publishWhileLive: false }]
      expect((await rebuild(() => rows.shift())).trips).toEqual(['test-a'])
    })

    it('is left out without a word when it is withheld', async () => {
      expect(await rebuild(() => ({ visibility: 'hidden', deletedAt: at(310) }))).toEqual({
        trips: ['test-a'],
        aboutEarly: [],
      })
    })

    it('a failing read of the trip_start fails the rebuild', async () => {
      const { ports } = world([earlyNote])
      const tripStarted = async () => {
        throw new Error('ledger read throttled')
      }
      await expect(rebuildAtlas({ ...ports, tripStarted })).rejects.toThrow('ledger read throttled')
    })
  })
})
