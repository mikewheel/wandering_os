import { describe, expect, it } from 'vitest'
import {
  anyLive,
  atlasAssetBase,
  atlasBounds,
  homeHref,
  loadAtlasData,
  parseAtlasData,
  retireSilentTrips,
  tripHref,
  tripStrokeColor,
} from './atlas'

const wireTrip = (over: Record<string, unknown> = {}) => ({
  id: 'jp-2026',
  name: 'Japan · Mar 2026',
  status: 'archived',
  startedAt: '2026-03-01T00:00:00.000Z',
  endedAt: '2026-03-14T00:00:00.000Z',
  bbox: [135.5, 34.6, 139.9, 35.8],
  route: [
    [139.7, 35.68],
    [135.5, 34.69],
  ],
  counts: { events: 42, photos: 11 },
  ...over,
})

const wireStray = (over: Record<string, unknown> = {}) => ({
  eventId: 'e-1',
  type: 'note',
  t: '2026-07-01T12:00:00.000Z',
  coords: [-122.4, 37.78],
  text: 'a stray thought',
  asset: null,
  thumb: null,
  ...over,
})

const wire = (over: Record<string, unknown> = {}) => ({
  schema: 'atlas.v1',
  generatedAt: '2026-07-06T12:00:00.000Z',
  trips: [wireTrip()],
  strays: [wireStray()],
  ...over,
})

describe('parseAtlasData (defensive — a broken atlas must never take the page down)', () => {
  it('copies only the fields the view needs', () => {
    const atlas = parseAtlasData(wire())
    expect(atlas.trips).toHaveLength(1)
    expect(atlas.trips[0]).toEqual({
      id: 'jp-2026',
      name: 'Japan · Mar 2026',
      status: 'archived',
      startedAt: '2026-03-01T00:00:00.000Z',
      endedAt: '2026-03-14T00:00:00.000Z',
      lastEventAt: null,
      bbox: [135.5, 34.6, 139.9, 35.8],
      route: [
        [139.7, 35.68],
        [135.5, 34.69],
      ],
      counts: { events: 42, photos: 11 },
    })
    expect(atlas.strays[0]).toEqual({
      eventId: 'e-1',
      type: 'note',
      t: '2026-07-01T12:00:00.000Z',
      coords: [-122.4, 37.78],
      text: 'a stray thought',
      asset: null,
      thumb: null,
      replyTo: null,
      media: null,
    })
  })

  it('keeps the question a stray bot reply names, and reads an atlas without the key as before', () => {
    const atlas = parseAtlasData(
      wire({
        strays: [
          wireStray(),
          wireStray({ eventId: 'e-2', type: 'bot_reply', replyTo: 'e-1' }),
          wireStray({ eventId: 'e-3', type: 'bot_reply' }),
          wireStray({ eventId: 'e-4', type: 'bot_reply', replyTo: 7 }),
        ],
      }),
    )
    expect(atlas.strays.map((s) => s.replyTo)).toEqual([null, 'e-1', null, null])
  })

  it('keeps the playable file of a stray voice note or video', () => {
    const voiceNote = { kind: 'audio', src: 'assets/e-2.m4a', durationSec: 10.7 }
    const video = { kind: 'video', src: 'assets/e-3.mp4', durationSec: 42, w: 1280, h: 720 }
    const atlas = parseAtlasData(
      wire({
        strays: [
          wireStray({ eventId: 'e-2', type: 'audio', media: voiceNote }),
          wireStray({
            eventId: 'e-3',
            type: 'video',
            asset: 'assets/e-3.jpg',
            thumb: 'assets/e-3.thumb.jpg',
            media: video,
          }),
        ],
      }),
    )
    expect(atlas.strays.map((s) => s.media)).toEqual([voiceNote, video])
    expect(atlas.strays[1]).toMatchObject({ type: 'video', thumb: 'assets/e-3.thumb.jpg' })
  })

  it('drops a malformed media and keeps the stray', () => {
    const atlas = parseAtlasData(
      wire({ strays: [wireStray({ type: 'audio', media: { kind: 'audio', src: 'assets/e-1.m4a' } })] }),
    )
    expect(atlas.strays).toHaveLength(1)
    expect(atlas.strays[0]!.media).toBeNull()
  })

  it('drops malformed rows and unknown stray types, keeps the rest', () => {
    const atlas = parseAtlasData(
      wire({
        trips: [wireTrip(), { junk: true }, wireTrip({ id: '' })],
        strays: [wireStray(), wireStray({ type: 'llm_exchange' }), 42, wireStray({ t: 7 })],
      }),
    )
    expect(atlas.trips).toHaveLength(1)
    expect(atlas.strays).toHaveLength(1)
  })

  it('location-less strays survive (coords null) — they list temporally', () => {
    const atlas = parseAtlasData(wire({ strays: [wireStray({ coords: null })] }))
    expect(atlas.strays[0]!.coords).toBeNull()
  })

  it('nullable trip geometry survives; garbage geometry drops to null', () => {
    const atlas = parseAtlasData(
      wire({
        trips: [
          wireTrip({ bbox: null, route: null }),
          wireTrip({ id: 'x2', bbox: [1, 2], route: [['a', 'b']] }),
        ],
      }),
    )
    expect(atlas.trips[0]!.bbox).toBeNull()
    expect(atlas.trips[0]!.route).toBeNull()
    expect(atlas.trips[1]!.bbox).toBeNull()
    expect(atlas.trips[1]!.route).toBeNull()
  })

  it('total garbage degrades to an empty atlas', () => {
    expect(parseAtlasData(null)).toEqual({ generatedAt: null, trips: [], strays: [] })
    expect(parseAtlasData('nope').trips).toEqual([])
    expect(parseAtlasData({ trips: 'x', strays: 9 }).strays).toEqual([])
  })
})

describe('atlasBounds (fit everything on load)', () => {
  it('spans trip routes, trip bboxes and stray coords', () => {
    const atlas = parseAtlasData(wire())
    expect(atlasBounds(atlas)).toEqual([
      [-122.4, 34.6],
      [139.9, 37.78],
    ])
  })

  it('uses bbox when a trip has no route, and skips coordless strays', () => {
    const atlas = parseAtlasData(
      wire({
        trips: [wireTrip({ route: null })],
        strays: [wireStray({ coords: null })],
      }),
    )
    expect(atlasBounds(atlas)).toEqual([
      [135.5, 34.6],
      [139.9, 35.8],
    ])
  })

  it('returns null when nothing has coordinates', () => {
    const atlas = parseAtlasData(
      wire({ trips: [wireTrip({ route: null, bbox: null })], strays: [wireStray({ coords: null })] }),
    )
    expect(atlasBounds(atlas)).toBeNull()
  })
})

describe('anyLive (drives the 30 s poll)', () => {
  it('true only when some trip is live', () => {
    expect(anyLive(parseAtlasData(wire()))).toBe(false)
    expect(
      anyLive(parseAtlasData(wire({ trips: [wireTrip(), wireTrip({ id: 'l', status: 'live', endedAt: null })] }))),
    ).toBe(true)
  })
})

describe('retireSilentTrips (same 6 h rule as the trip page)', () => {
  const NOW = Date.parse('2026-07-02T18:00:00.000Z')
  const statusOf = (over: Record<string, unknown>) =>
    retireSilentTrips(
      parseAtlasData(wire({ trips: [wireTrip({ status: 'live', endedAt: null, ...over })] })),
      NOW,
    ).trips[0]!.status

  it('keeps a trip heard from in the last 6 hours live', () => {
    expect(statusOf({ lastEventAt: '2026-07-02T12:00:01.000Z' })).toBe('live')
  })

  it('archives a trip that went silent without ending', () => {
    expect(statusOf({ lastEventAt: '2026-07-02T11:59:59.000Z' })).toBe('archived')
  })

  it('falls back to the start time for atlases published without lastEventAt', () => {
    expect(statusOf({ startedAt: '2026-07-02T17:00:00.000Z' })).toBe('live')
    expect(statusOf({ startedAt: '2026-06-01T17:00:00.000Z' })).toBe('archived')
  })
})

describe('tripHref / atlasAssetBase (published vs fixture sources)', () => {
  it('published atlas links to the real trip pages', () => {
    expect(tripHref('jp-2026', 'published')).toBe('/trips/jp-2026/')
  })

  it('fixture atlas links to the committed fixture trips', () => {
    expect(tripHref('sf-archived', 'fixture')).toBe('?trip=fixtures/sf-archived')
  })

  it('asset paths resolve against the atlas directory that served the data', () => {
    expect(atlasAssetBase('published', '/')).toBe('/atlas/')
    expect(atlasAssetBase('fixture', '/')).toBe('/fixtures/atlas/')
  })
})

describe('homeHref (from a trip page back to the homepage)', () => {
  it('leads to the base path, which shows the homepage', () => {
    expect(homeHref('', '/')).toBe('/')
    expect(homeHref('?trip=trips/jp-2026', '/viewer/')).toBe('/viewer/')
  })

  it('keeps the other settings of the address and drops the trip', () => {
    expect(homeHref('?trip=trips/jp-2026&api=/mock-api&style=dark', '/')).toBe('/?api=%2Fmock-api&style=dark')
  })
})

describe('tripStrokeColor (distinguishable per-trip hues)', () => {
  it('is deterministic and distinct for neighboring trips', () => {
    expect(tripStrokeColor(0)).toBe(tripStrokeColor(0))
    const four = [0, 1, 2, 3].map(tripStrokeColor)
    expect(new Set(four).size).toBe(4)
  })
})

describe('loadAtlasData (published first; fixture only in dev or on a first-load 404)', () => {
  const okJson = (body: unknown) =>
    ({ ok: true, status: 200, json: async () => body }) as unknown as Response
  const notFound = { ok: false, status: 404, json: async () => null } as unknown as Response
  const serverError = { ok: false, status: 503, json: async () => null } as unknown as Response

  let urlsSeenList: string[] = []
  const urlsSeen = () => urlsSeenList
  const resetUrls = () => {
    urlsSeenList = []
  }
  const tracking = (respond: (url: string) => Response) =>
    (async (url: RequestInfo | URL) => {
      const u = String(url)
      urlsSeenList.push(u)
      return respond(u)
    }) as typeof fetch

  it('prefers the published atlas', async () => {
    const fetchFn = (async (url: RequestInfo | URL) => {
      expect(String(url)).toBe('/atlas/data.json')
      return okJson(wire())
    }) as typeof fetch
    const loaded = await loadAtlasData('/', fetchFn)
    expect(loaded!.source).toBe('published')
    expect(loaded!.atlas.trips).toHaveLength(1)
  })

  it('production first load: a definitive 404 falls back to the committed fixture', async () => {
    resetUrls()
    const fetchFn = tracking((u) => (u.includes('fixtures') ? okJson(wire()) : notFound))
    const loaded = await loadAtlasData('/', fetchFn, { dev: false })
    expect(urlsSeen()).toEqual(['/atlas/data.json', '/fixtures/atlas/data.json'])
    expect(loaded!.source).toBe('fixture')
  })

  it('production first load: a transient 5xx returns null — fixtures are never presented as real', async () => {
    resetUrls()
    const fetchFn = tracking(() => serverError)
    expect(await loadAtlasData('/', fetchFn, { dev: false })).toBeNull()
    expect(urlsSeen()).toEqual(['/atlas/data.json']) // the fixture was not even fetched
  })

  it('production first load: a network error returns null, no fixture fetch', async () => {
    resetUrls()
    const fetchFn = tracking(() => {
      throw new Error('offline')
    })
    expect(await loadAtlasData('/', fetchFn, { dev: false })).toBeNull()
    expect(urlsSeen()).toEqual(['/atlas/data.json'])
  })

  it('dev first load: any failure may fall back to the fixture (local homepage stays alive)', async () => {
    resetUrls()
    const fetchFn = tracking((u) => (u.includes('fixtures') ? okJson(wire()) : serverError))
    const loaded = await loadAtlasData('/', fetchFn, { dev: true })
    expect(loaded!.source).toBe('fixture')
  })

  it('a failed poll returns null so the caller keeps the last-good atlas — even in dev', async () => {
    resetUrls()
    const fetchFn = tracking(() => serverError)
    expect(await loadAtlasData('/', fetchFn, { poll: true, dev: true })).toBeNull()
    expect(urlsSeen()).toEqual(['/atlas/data.json'])
  })

  it('a 404 mid-session (poll) also keeps last-good — never swaps to fixtures', async () => {
    resetUrls()
    const fetchFn = tracking(() => notFound)
    expect(await loadAtlasData('/', fetchFn, { poll: true, dev: false })).toBeNull()
    expect(urlsSeen()).toEqual(['/atlas/data.json'])
  })

  it('a successful poll returns the fresh published atlas', async () => {
    const fetchFn = (async () => okJson(wire())) as typeof fetch
    const loaded = await loadAtlasData('/', fetchFn, { poll: true, dev: false })
    expect(loaded!.source).toBe('published')
  })

  it('returns null when both are unreachable', async () => {
    const fetchFn = (async () => {
      throw new Error('offline')
    }) as typeof fetch
    expect(await loadAtlasData('/', fetchFn, { dev: true })).toBeNull()
  })
})
