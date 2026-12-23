import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  PUBLISHED_EVENT_TYPES,
  atlasStraySchema,
  dataJsonSchema,
  liveJsonSchema,
  publishedEventSchema,
  publishedMediaSchema,
} from '../src/schema.js'
import { buildPublishedTrip } from '../src/core.js'
import { buildSnapshotFromEnvelopes } from '../src/source.js'
import { at, eid, makeEnvelope } from './helpers.js'

/**
 * The viewer's data contract is already shipped as committed fixtures
 * (web/public/fixtures). The publisher's zod schema mirrors PRD §9.2/§9.3 and
 * the fixtures must validate against it — so the two can never drift.
 */
const fixturesDir = join(
  dirname(fileURLToPath(import.meta.url)),
  '..', '..', '..', 'web', 'public', 'fixtures',
)

const readJson = (slug: string, file: string): unknown =>
  JSON.parse(readFileSync(join(fixturesDir, slug, file), 'utf8'))

describe('published contract (PRD §9.2/§9.3) vs the committed viewer fixtures', () => {
  for (const slug of ['sf-archived', 'sf-live'] as const) {
    it(`${slug}/data.json validates`, () => {
      const data = dataJsonSchema.parse(readJson(slug, 'data.json'))
      expect(data.route.type).toBe('LineString')
      expect(data.route.coordinates.length).toBeGreaterThan(100)
      expect(data.events.length).toBeGreaterThan(10)
      // archived trips end; live trips don't
      if (data.trip.status === 'archived') {
        expect(data.trip.endedAt).not.toBeNull()
        expect(data.events.at(-1)?.type).toBe('trip_end')
      } else {
        expect(data.trip.endedAt).toBeNull()
      }
      // photo events carry assets, notes never do
      for (const event of data.events) {
        if (event.type === 'photo') expect(event.asset).not.toBeNull()
        if (event.type === 'note') expect(event.asset).toBeNull()
      }
      // photos have a place of their own, and every other event borrows the route's
      for (const event of data.events) {
        expect(event.coordsFrom, event.type).toBe(event.type === 'photo' ? undefined : 'route')
      }
      // every bot_reply points at a published event
      const ids = new Set(data.events.map((e) => e.id))
      for (const event of data.events) {
        if (event.replyTo !== null) expect(ids.has(event.replyTo)).toBe(true)
      }
    })

    it(`${slug}: every photo is a committed file at the paths the publisher writes`, () => {
      // The viewer's tests load the fixtures as a published trip, whose
      // photos the publisher writes into the trip's folder.
      const data = dataJsonSchema.parse(readJson(slug, 'data.json'))
      const photos = data.events.filter((event) => event.type === 'photo')
      expect(photos.length).toBeGreaterThan(0)
      for (const { id, asset } of photos) {
        expect(asset).toMatchObject({ src: `assets/${id}.jpg`, thumb: `assets/${id}.thumb.jpg` })
        expect(existsSync(join(fixturesDir, slug, asset!.src)), asset!.src).toBe(true)
        expect(existsSync(join(fixturesDir, slug, asset!.thumb)), asset!.thumb).toBe(true)
      }
    })

    it(`${slug}/live.json validates and agrees with data.json`, () => {
      const live = liveJsonSchema.parse(readJson(slug, 'live.json'))
      const data = dataJsonSchema.parse(readJson(slug, 'data.json'))
      expect(live.status).toBe(data.trip.status)
      expect(live.stats).toEqual(data.trip.stats)
      expect(live.headEventId).toBe(data.events.at(-1)?.id)
    })
  }

  it('sf-video validates: a video plays from its cleaned file behind its poster', () => {
    const data = dataJsonSchema.parse(readJson('sf-video', 'data.json'))
    const live = liveJsonSchema.parse(readJson('sf-video', 'live.json'))
    expect(live.headEventId).toBe(data.events.at(-1)?.id)
    const videos = data.events.filter((event) => event.type === 'video')
    expect(videos).toHaveLength(1)
    expect(videos[0]).toMatchObject({
      asset: { src: `assets/${videos[0]!.id}.jpg`, thumb: `assets/${videos[0]!.id}.thumb.jpg` },
      media: { kind: 'video', src: `assets/${videos[0]!.id}.mp4` },
    })
  })

  it('rejects out-of-range coordinates and unknown keys (strict contract)', () => {
    const good = dataJsonSchema.parse(readJson('sf-archived', 'data.json'))
    expect(() =>
      dataJsonSchema.parse({
        ...good,
        route: { type: 'LineString', coordinates: [[200, 95]] },
      }),
    ).toThrow()
    expect(() =>
      liveJsonSchema.parse({
        status: 'live',
        lastEventAt: '2026-07-02T00:00:00.000Z',
        headEventId: 'x',
        stats: { km: 1, days: 1, events: 1 },
        deviceId: 'leak', // friend-facing surfaces never expose device metadata
      }),
    ).toThrow()
  })
})

describe('voice notes: media and transcript (PRD §9.2)', () => {
  const voiceNote = {
    id: 'e1',
    type: 'audio',
    t: '2026-07-08T00:52:13.859Z',
    text: 'Sound of rain',
    coords: null,
    asset: null,
    replyTo: null,
  }
  const audio = { kind: 'audio', src: 'assets/e1.m4a', durationSec: 10.7 }
  const video = { kind: 'video', src: 'assets/e2.mp4', durationSec: 42.5, w: 1280, h: 720 }

  it('an event may carry its playable file and its transcript', () => {
    const event = publishedEventSchema.parse({
      ...voiceNote,
      media: audio,
      transcript: 'Rain on the tent all night.',
    })
    expect(event.media).toEqual(audio)
    expect(event.transcript).toBe('Rain on the tent all night.')
  })

  it('an event without either key still validates', () => {
    expect(publishedEventSchema.parse(voiceNote)).toEqual(voiceNote)
  })

  it('a video carries its display size', () => {
    expect(publishedMediaSchema.parse(video)).toEqual(video)
    const { w: _w, ...sizeless } = video
    expect(publishedMediaSchema.safeParse(sizeless).success).toBe(false)
  })

  it('is strict: unknown keys, unknown kinds and empty values are refused', () => {
    expect(publishedMediaSchema.safeParse({ ...audio, model: 'iPhone 12 Pro' }).success).toBe(false)
    expect(publishedMediaSchema.safeParse({ ...audio, kind: 'image' }).success).toBe(false)
    expect(publishedMediaSchema.safeParse({ ...audio, durationSec: 0 }).success).toBe(false)
    expect(publishedMediaSchema.safeParse({ ...audio, src: '' }).success).toBe(false)
    expect(publishedEventSchema.safeParse({ ...voiceNote, transcript: '' }).success).toBe(false)
  })
})

describe('videos publish (PRD §9.2, decided 2026-12-22)', () => {
  const poster = { src: 'assets/e2.jpg', thumb: 'assets/e2.thumb.jpg', w: 1280, h: 720 }
  const media = { kind: 'video', src: 'assets/e2.mp4', durationSec: 42.5, w: 1280, h: 720 }

  it('a video event carries its poster as asset and its file as media', () => {
    expect(PUBLISHED_EVENT_TYPES).toContain('video')
    const event = {
      id: 'e2',
      type: 'video',
      t: '2026-12-22T14:05:00.000Z',
      text: 'Ferry leaving',
      coords: null,
      asset: poster,
      replyTo: null,
      media,
    }
    expect(publishedEventSchema.parse(event)).toEqual(event)
    // a video without cover art, or one whose file was refused
    expect(publishedEventSchema.safeParse({ ...event, asset: null }).success).toBe(true)
    const { media: _media, ...textOnly } = event
    expect(publishedEventSchema.safeParse({ ...textOnly, asset: null }).success).toBe(true)
  })

  it('a stray video carries its poster as asset and thumb, and its file as media', () => {
    const stray = {
      eventId: 'e2',
      type: 'video',
      t: '2026-12-22T14:05:00.000Z',
      coords: null,
      text: 'Ferry leaving',
      asset: poster.src,
      thumb: poster.thumb,
      media,
    }
    expect(atlasStraySchema.parse(stray)).toEqual(stray)
  })
})

describe('pause/resume + workout publish (JULY4 report S6/S9)', () => {
  it('trip_pause, trip_resume and workout are published event types', () => {
    for (const type of ['trip_pause', 'trip_resume', 'workout']) {
      expect(PUBLISHED_EVENT_TYPES).toContain(type)
      expect(() =>
        publishedEventSchema.parse({
          id: 'e1',
          type,
          t: '2026-07-04T14:05:00.000Z',
          text: null,
          coords: null,
          asset: null,
          replyTo: null,
        }),
      ).not.toThrow()
    }
  })
})

describe('the mark of a place from the route', () => {
  const note = {
    id: 'e1',
    type: 'note',
    t: '2026-07-08T00:52:13.859Z',
    text: 'Sound of rain',
    coords: [-122.4, 37.785],
    asset: null,
    replyTo: null,
  }

  it('is optional and has one value', () => {
    expect(publishedEventSchema.parse(note)).toEqual(note)
    const marked = { ...note, coordsFrom: 'route' }
    expect(publishedEventSchema.parse(marked)).toEqual(marked)
    for (const coordsFrom of ['zone', 'phone', '', true, null]) {
      expect(publishedEventSchema.safeParse({ ...note, coordsFrom }).success).toBe(false)
    }
  })

  it('goes with a place: an event without coordinates carries none', () => {
    expect(publishedEventSchema.safeParse({ ...note, coords: null }).success).toBe(true)
    expect(publishedEventSchema.safeParse({ ...note, coords: null, coordsFrom: 'route' }).success).toBe(false)
  })
})

describe("the trip's UTC offset", () => {
  it('is published in data.json, for the time editor, and null when unknown', async () => {
    const trip = 'test-tz-offset'
    for (const tzOffsetMin of [345, null]) {
      const snapshot = buildSnapshotFromEnvelopes(trip, [
        makeEnvelope({ eventId: eid(1), type: 'trip_start', tripId: trip, text: 'Pokhara', createdAt: at(0), tzOffsetMin }),
        makeEnvelope({ eventId: eid(2), type: 'note', tripId: trip, text: 'tea', createdAt: at(60), tzOffsetMin }),
      ])
      const { data } = await buildPublishedTrip(snapshot, [], async () => null)
      expect(dataJsonSchema.parse(data).trip.tzOffsetMin).toBe(tzOffsetMin)
    }
  })
})

describe("a bot reply's question", () => {
  const trip = 'test-reply'
  const QUESTION = '0197D2A6-0000-4000-8000-00000000000A'

  /** The `replyTo` of each published event, by its id. The reply is `eid(3)` and names `named`. */
  const repliesOf = async (named: string, asked: boolean) => {
    const snapshot = buildSnapshotFromEnvelopes(trip, [
      makeEnvelope({ eventId: eid(1), type: 'trip_start', tripId: trip, text: 'Maine', createdAt: at(0) }),
      ...(asked
        ? [makeEnvelope({ eventId: QUESTION, type: 'note', tripId: trip, text: '@bot which bird is this?', createdAt: at(60) })]
        : []),
      makeEnvelope({ eventId: eid(3), type: 'bot_reply', tripId: trip, text: 'A heron.', createdAt: at(70), meta: { replyTo: named } }),
    ])
    const { data } = await buildPublishedTrip(snapshot, [], async () => null)
    return new Map(dataJsonSchema.parse(data).events.map((event) => [event.id, event.replyTo]))
  }

  it('is named with the id that the page lists, also when the reply writes it in another case', async () => {
    for (const named of [QUESTION, QUESTION.toLowerCase()]) {
      const replies = await repliesOf(named, true)
      expect(replies.get(eid(3))).toBe(QUESTION)
      expect(replies.get(QUESTION)).toBeNull()
    }
  })

  it('is left out when the page does not list it', async () => {
    expect((await repliesOf(QUESTION, false)).get(eid(3))).toBeNull()
  })
})
