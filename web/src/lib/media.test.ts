import { describe, expect, it } from 'vitest'
import type { Ev, Media, TripData } from '../types'
import { formatDayTime } from './format'
import {
  assetUrl,
  mediaLabel,
  playableMedia,
  playerSource,
  readMedia,
  readTranscript,
  resolveTripAssets,
} from './media'

const TRIP_BASE = '/trips/jp-2026/'

describe('assetUrl', () => {
  it('puts a relative path under the trip directory', () => {
    expect(assetUrl(TRIP_BASE, 'assets/e1.jpg')).toBe('/trips/jp-2026/assets/e1.jpg')
    expect(assetUrl('/fixtures/sf-archived/', 'assets/e1.thumb.jpg')).toBe(
      '/fixtures/sf-archived/assets/e1.thumb.jpg',
    )
  })

  it('keeps a URL that has a scheme', () => {
    const remote = 'https://picsum.photos/seed/wos/1600/1200'
    expect(assetUrl(TRIP_BASE, remote)).toBe(remote)
    expect(assetUrl(TRIP_BASE, 'HTTPS://picsum.photos/x')).toBe('HTTPS://picsum.photos/x')
    expect(assetUrl(TRIP_BASE, 'data:image/gif;base64,R0lGODlhAQABAAAAACw=')).toBe(
      'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
    )
  })

  it('keeps a path that starts at the site root', () => {
    expect(assetUrl(TRIP_BASE, '/atlas/assets/e1.jpg')).toBe('/atlas/assets/e1.jpg')
    expect(assetUrl(TRIP_BASE, '//cdn.example/e1.jpg')).toBe('//cdn.example/e1.jpg')
  })

  it('treats a colon after the first path segment as part of a relative path', () => {
    expect(assetUrl(TRIP_BASE, 'assets/12:30.jpg')).toBe('/trips/jp-2026/assets/12:30.jpg')
  })
})

const ev = (id: string, asset: Ev['asset'] = null): Ev => ({
  id,
  type: asset ? 'photo' : 'note',
  t: '2026-07-02T18:00:00.000Z',
  text: null,
  coords: null,
  asset,
  replyTo: null,
})

const voiceNote = (id: string, media: NonNullable<Ev['media']>, transcript?: string): Ev => ({
  ...ev(id),
  type: 'audio',
  text: 'Sound of rain',
  media,
  ...(transcript === undefined ? {} : { transcript }),
})

const tripWith = (events: Ev[]): TripData => ({
  trip: {
    id: 'jp-2026',
    name: 'Japan · Jul 2026',
    startedAt: '2026-07-02T17:00:00.000Z',
    endedAt: null,
    summary: '',
    status: 'live',
    stats: { km: 1.2, days: 1, events: events.length },
  },
  route: { type: 'LineString', coordinates: [[-122.4, 37.78]] },
  stays: [],
  events,
})

describe('resolveTripAssets', () => {
  it('makes asset.src and asset.thumb absolute', () => {
    const data = tripWith([
      ev('e1', { src: 'assets/e1.jpg', thumb: 'assets/e1.thumb.jpg', w: 1600, h: 1200 }),
    ])
    expect(resolveTripAssets(data, TRIP_BASE).events[0]!.asset).toEqual({
      src: '/trips/jp-2026/assets/e1.jpg',
      thumb: '/trips/jp-2026/assets/e1.thumb.jpg',
      w: 1600,
      h: 1200,
    })
  })

  it('keeps asset URLs that are already absolute', () => {
    const asset = {
      src: 'https://picsum.photos/seed/wos/1600/1200',
      thumb: 'https://picsum.photos/seed/wos/320/240',
      w: 1600,
      h: 1200,
    }
    expect(resolveTripAssets(tripWith([ev('e1', asset)]), TRIP_BASE).events[0]!.asset).toEqual(asset)
  })

  it('leaves events without assets alone', () => {
    const data = tripWith([
      ev('e1'),
      ev('e2', { src: 'assets/e2.jpg', thumb: 'assets/e2.thumb.jpg', w: 800, h: 600 }),
      ev('e3'),
    ])
    const resolved = resolveTripAssets(data, TRIP_BASE)
    expect(resolved.events.map((e) => e.id)).toEqual(['e1', 'e2', 'e3'])
    expect(resolved.events[0]).toEqual(ev('e1'))
    expect(resolved.events[2]).toEqual(ev('e3'))
  })

  it('keeps the trip, route and stays', () => {
    const data = tripWith([ev('e1')])
    const resolved = resolveTripAssets(data, TRIP_BASE)
    expect(resolved.trip).toEqual(data.trip)
    expect(resolved.route).toEqual(data.route)
    expect(resolved.stays).toEqual(data.stays)
  })

  it('returns a copy and leaves its input unchanged', () => {
    const data = tripWith([
      ev('e1', { src: 'assets/e1.jpg', thumb: 'assets/e1.thumb.jpg', w: 1600, h: 1200 }),
      voiceNote('e2', { kind: 'audio', src: 'assets/e2.m4a', durationSec: 10.7 }, 'Rain on the roof.'),
    ])
    const before = structuredClone(data)
    resolveTripAssets(data, TRIP_BASE)
    expect(data).toEqual(before)
  })

  it('makes media.src absolute', () => {
    const data = tripWith([
      voiceNote('e1', { kind: 'audio', src: 'assets/e1.m4a', durationSec: 10.7 }),
      {
        ...ev('e2', { src: 'assets/e2.jpg', thumb: 'assets/e2.thumb.jpg', w: 1280, h: 720 }),
        type: 'video',
        media: { kind: 'video', src: 'assets/e2.mp4', durationSec: 42, w: 1280, h: 720 },
      },
    ])
    const [audio, video] = resolveTripAssets(data, TRIP_BASE).events
    expect(audio!.media).toEqual({ kind: 'audio', src: '/trips/jp-2026/assets/e1.m4a', durationSec: 10.7 })
    expect(video!.media).toEqual({
      kind: 'video',
      src: '/trips/jp-2026/assets/e2.mp4',
      durationSec: 42,
      w: 1280,
      h: 720,
    })
    expect(video!.asset!.src).toBe('/trips/jp-2026/assets/e2.jpg')
  })

  it('keeps a media URL that is already absolute', () => {
    const media = { kind: 'audio', src: 'https://cdn.example/e1.m4a', durationSec: 3 } as const
    expect(resolveTripAssets(tripWith([voiceNote('e1', media)]), TRIP_BASE).events[0]!.media).toEqual(media)
  })

  it('keeps the transcript', () => {
    const data = tripWith([
      voiceNote('e1', { kind: 'audio', src: 'assets/e1.m4a', durationSec: 3 }, 'Rain on the roof.'),
    ])
    expect(resolveTripAssets(data, TRIP_BASE).events[0]!.transcript).toBe('Rain on the roof.')
  })

  it('drops a malformed media or transcript and keeps the rest of the event', () => {
    const malformed = {
      ...ev('e1'),
      type: 'audio',
      text: 'Sound of rain',
      media: { kind: 'audio', src: '', durationSec: 3 },
      transcript: 42,
    } as unknown as Ev
    const resolved = resolveTripAssets(tripWith([malformed]), TRIP_BASE).events[0]!
    expect(resolved).toEqual({ ...ev('e1'), type: 'audio', text: 'Sound of rain' })
    expect('media' in resolved).toBe(false)
    expect('transcript' in resolved).toBe(false)
  })

  it('adds no keys to an event published without media or transcript', () => {
    const resolved = resolveTripAssets(tripWith([ev('e1')]), TRIP_BASE).events[0]!
    expect(Object.keys(resolved).sort()).toEqual(Object.keys(ev('e1')).sort())
  })
})

describe('readMedia', () => {
  it('reads a voice note', () => {
    expect(readMedia({ kind: 'audio', src: 'assets/e1.m4a', durationSec: 10.7 })).toEqual({
      kind: 'audio',
      src: 'assets/e1.m4a',
      durationSec: 10.7,
    })
  })

  it('reads a video with its display size', () => {
    expect(readMedia({ kind: 'video', src: 'assets/e1.mp4', durationSec: 42, w: 720, h: 1280 })).toEqual({
      kind: 'video',
      src: 'assets/e1.mp4',
      durationSec: 42,
      w: 720,
      h: 1280,
    })
  })

  it('copies only the keys the viewer uses', () => {
    expect(readMedia({ kind: 'audio', src: 'assets/e1.m4a', durationSec: 3, make: 'Apple', w: 1 })).toEqual({
      kind: 'audio',
      src: 'assets/e1.m4a',
      durationSec: 3,
    })
  })

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['a string', 'assets/e1.m4a'],
    ['an array', [{ kind: 'audio', src: 'assets/e1.m4a', durationSec: 3 }]],
    ['an unknown kind', { kind: 'image', src: 'assets/e1.jpg', durationSec: 3 }],
    ['no kind', { src: 'assets/e1.m4a', durationSec: 3 }],
    ['no src', { kind: 'audio', durationSec: 3 }],
    ['an empty src', { kind: 'audio', src: '', durationSec: 3 }],
    ['a src that is not a string', { kind: 'audio', src: 7, durationSec: 3 }],
    ['no duration', { kind: 'audio', src: 'assets/e1.m4a' }],
    ['a zero duration', { kind: 'audio', src: 'assets/e1.m4a', durationSec: 0 }],
    ['a negative duration', { kind: 'audio', src: 'assets/e1.m4a', durationSec: -1 }],
    ['a duration that is not a number', { kind: 'audio', src: 'assets/e1.m4a', durationSec: '3' }],
    ['an infinite duration', { kind: 'audio', src: 'assets/e1.m4a', durationSec: Infinity }],
    ['a video without a size', { kind: 'video', src: 'assets/e1.mp4', durationSec: 3 }],
    ['a video without a height', { kind: 'video', src: 'assets/e1.mp4', durationSec: 3, w: 1280 }],
    ['a video with a zero width', { kind: 'video', src: 'assets/e1.mp4', durationSec: 3, w: 0, h: 720 }],
    ['a video with a size that is not a number', { kind: 'video', src: 'assets/e1.mp4', durationSec: 3, w: '1280', h: 720 }],
  ])('drops %s', (_name, value) => {
    expect(readMedia(value)).toBeNull()
  })
})

describe('readTranscript', () => {
  it('reads a transcript', () => {
    expect(readTranscript('Rain on the roof.')).toBe('Rain on the roof.')
  })

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['an empty string', ''],
    ['only white space', ' \n '],
    ['a number', 42],
    ['an object', { text: 'Rain on the roof.' }],
  ])('drops %s', (_name, value) => {
    expect(readTranscript(value)).toBeNull()
  })
})

const AUDIO: Media = { kind: 'audio', src: '/trips/jp-2026/assets/e1.m4a', durationSec: 10.7 }
const VIDEO: Media = { kind: 'video', src: '/trips/jp-2026/assets/e2.mp4', durationSec: 42, w: 1280, h: 720 }

describe('playableMedia', () => {
  it('plays a voice note and a video', () => {
    expect(playableMedia('audio', AUDIO)).toBe(AUDIO)
    expect(playableMedia('video', VIDEO)).toBe(VIDEO)
  })

  it('plays nothing when the file does not match the event type', () => {
    expect(playableMedia('audio', VIDEO)).toBeNull()
    expect(playableMedia('video', AUDIO)).toBeNull()
    expect(playableMedia('photo', AUDIO)).toBeNull()
  })

  it('plays nothing without a file', () => {
    expect(playableMedia('audio', undefined)).toBeNull()
    expect(playableMedia('video', null)).toBeNull()
  })
})

describe('playerSource', () => {
  it('a voice note fetches its metadata, so the control shows its length', () => {
    expect(playerSource(AUDIO, { poster: false, eager: true })).toEqual({ src: AUDIO.src, preload: 'metadata' })
  })

  it('a video with a poster fetches nothing until play', () => {
    expect(playerSource(VIDEO, { poster: true, eager: true })).toEqual({ src: VIDEO.src, preload: 'none' })
  })

  it('a video without a poster fetches its metadata and asks for the first frame', () => {
    expect(playerSource(VIDEO, { poster: false, eager: true })).toEqual({
      src: `${VIDEO.src}#t=0.001`,
      preload: 'metadata',
    })
  })

  it('keeps a fragment the file already has', () => {
    const cued = { ...VIDEO, src: `${VIDEO.src}#t=5` }
    expect(playerSource(cued, { poster: false, eager: true }).src).toBe(cued.src)
  })

  it('fetches nothing until play where many players share a page', () => {
    for (const media of [AUDIO, VIDEO]) {
      for (const poster of [true, false]) {
        expect(playerSource(media, { poster, eager: false })).toEqual({ src: media.src, preload: 'none' })
      }
    }
  })
})

describe('mediaLabel', () => {
  const T = '2026-07-08T00:52:13.859Z'

  it('names a recording by its kind and caption', () => {
    expect(mediaLabel('audio', 'Sound of rain', T)).toBe('Voice note: Sound of rain')
    expect(mediaLabel('video', 'Ferry leaving', T)).toBe('Video: Ferry leaving')
  })

  it('names a recording without a caption by its kind and time', () => {
    expect(mediaLabel('audio', null, T)).toBe(`Voice note, ${formatDayTime(T)}`)
    expect(mediaLabel('video', '', T)).toBe(`Video, ${formatDayTime(T)}`)
  })

  it('shortens a long caption', () => {
    const caption = 'word '.repeat(40).trim()
    const label = mediaLabel('audio', caption, T)
    expect(label.length).toBeLessThanOrEqual('Voice note: '.length + 80)
    expect(label.endsWith('…')).toBe(true)
    expect(caption.startsWith(label.slice('Voice note: '.length, -1))).toBe(true)
  })

  it('counts and cuts a caption by characters, so an emoji stays whole', () => {
    expect(mediaLabel('audio', `${'a'.repeat(78)}🌅${'b'.repeat(10)}`, T)).toBe(`Voice note: ${'a'.repeat(78)}🌅…`)
    expect(mediaLabel('audio', `${'a'.repeat(79)}🌅`, T)).toBe(`Voice note: ${'a'.repeat(79)}🌅`)
  })
})
